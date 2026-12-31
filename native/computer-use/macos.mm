#import <AppKit/AppKit.h>
#include <ApplicationServices/ApplicationServices.h>
#include <Carbon/Carbon.h>
#include <CoreFoundation/CoreFoundation.h>
#include <CoreGraphics/CoreGraphics.h>
#import <ImageIO/ImageIO.h>
#include <IOKit/hidsystem/IOHIDLib.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#include <Security/Security.h>
#include <dlfcn.h>
#include <fcntl.h>
#include <libproc.h>
#include <node_api.h>
#include <poll.h>
#include <stdlib.h>
#include <time.h>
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
#include <unordered_map>
#include <unordered_set>
#include <vector>

namespace {

constexpr int32_t kNativeAbiVersion = 3;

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

// System-wide monotonic CLOCK_UPTIME_RAW in nanoseconds (shared identically across independent macOS processes).
inline uint64_t NowUptimeRawNs() {
  return clock_gettime_nsec_np(CLOCK_UPTIME_RAW);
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

struct ScopedDirectUiOpState {
  std::atomic<int> phase{static_cast<int>(DirectDispatchPhase::PreDispatch)};
  std::atomic<bool> cancelRequested{false};
};

struct ActiveRealAxWindowEntry {
  std::string opId;
  AXUIElementRef axWin = nullptr;  // retained while active/draining, released on erase
  int64_t windowId = 0;
  int32_t pid = 0;
  bool isKeyboard = false;
};

std::atomic<uint64_t> gGlobalEmergencySeq{0};
std::mutex gScopedDirectUiMutex;
std::unordered_map<std::string, std::shared_ptr<ScopedDirectUiOpState>> gScopedDirectUiStates;
std::unordered_set<std::string> gScopedActiveTargetKeys;
std::vector<ActiveRealAxWindowEntry> gScopedActiveRealWindows;
std::unordered_set<std::string> gCancelledScopedOpIds;
std::deque<std::string> gCancelledScopedOpOrder;
constexpr size_t kMaxCancelledScopedOpIds = 256;

std::atomic<double> gLastPhysEventX{std::numeric_limits<double>::quiet_NaN()};
std::atomic<double> gLastPhysEventY{std::numeric_limits<double>::quiet_NaN()};

// ---- Bounded Lock-Free SPSC Critical Takeover Signal Queue (zero trajectory, zero keycodes) ----
constexpr size_t kRawSignalRingCap = 64;
constexpr size_t kResolvedSignalRingCap = 64;

struct RawTakeoverSignal {
  uint64_t seq = 0;
  uint64_t monitorGen = 0;  // active watch/lifecycle generation (unique across watch & monitor restarts)
  uint64_t eventUptimeRawNs = 0;
  int32_t kind = 0;  // 2=mouse_button, 3=mouse_scroll, 4=keyboard, 5=modifier_flags
  bool hasPoint = false;
  double x = 0.0;
  double y = 0.0;
  int32_t fgPidAtEvent = 0;
  uint64_t focusSeqAtEvent = 0;
};

struct PointerHitResult {
  bool valid = false;
  bool ambiguous = false;
  bool onEmptyDesktop = false;
  int32_t pid = 0;
  int64_t windowId = 0;
};

struct FocusedWindowIdResult {
  bool valid = false;
  int32_t pid = 0;
  int64_t windowId = 0;
  std::string diagCode;
};

struct ResolvedTakeoverSignal {
  uint64_t seq = 0;
  uint64_t monitorGen = 0;
  uint64_t eventUptimeRawNs = 0;
  int32_t kind = 0;
  bool eventTimeTargetProven = false;
  bool keyboardFocusStable = false;
  bool hasPointerHit = false;
  bool hitValid = false;
  bool hitAmbiguous = false;
  bool hitOnEmptyDesktop = false;
  int32_t hitPid = 0;
  int64_t hitWindowId = 0;
  bool fgValid = false;
  bool fgAmbiguous = false;
  int32_t fgPid = 0;
  int64_t fgWindowId = 0;
  std::string fgDiagCode;
};

// Generation & single-producer wait-free state:
// - gActiveWatchGen == 0 when watch is OFF (hook NEVER allocates a sequence number or pushes while OFF!).
// - Every monitor lifecycle change OR watch activation (0 -> newGen) increments gNextTakeoverGen.
// - gProducerState packs (gen << 32) | (seq & 0xFFFFFFFF) atomically so CAS never sees torn reads.
std::atomic<uint64_t> gNextTakeoverGen{1};
std::atomic<uint64_t> gActiveWatchGen{0};
std::atomic<uint64_t> gProducerState{0};
std::atomic<uint64_t> gRawRingHead{0};
std::atomic<uint64_t> gRawRingTail{0};
std::atomic<uint64_t> gRawRingOverflowGen{0};
std::atomic<uint64_t> gRawRingOverflowSeq{0};
std::atomic<int32_t> gScopedActiveOpsCount{0};
uint64_t gTapProducerGen = 0;
uint64_t gTapProducerSeq = 0;
RawTakeoverSignal gRawSignalRing[kRawSignalRingCap];

std::mutex gTakeoverResolveMutex;
std::deque<ResolvedTakeoverSignal> gResolvedSignals;
uint64_t gResolvedActiveGen = 0;
uint64_t gResolvedLatestSeq = 0;

int gSignalWakePipe[2] = {-1, -1};
std::atomic<int> gSignalWakeWriteFd{-1};
std::thread gSignalResolverThread;

FocusedWindowIdResult QueryFocusedWindowIdsThreadSafe(int64_t deadlineMs);
int32_t ReadTrackedFrontmostPidAtomic();
uint64_t ReadTrackedFocusChangeSeqAtomic();

std::mutex gOverlayWindowIdsMutex;
std::unordered_set<int64_t> gClickThroughOverlayWindowIds;
std::unordered_set<int64_t> gInteractiveOverlayWindowIds;

uint64_t PackGenSeq(uint64_t gen, uint64_t seq) {
  return ((gen & 0xFFFFFFFFULL) << 32) | (seq & 0xFFFFFFFFULL);
}

uint64_t UnpackGen(uint64_t packed) {
  return (packed >> 32) & 0xFFFFFFFFULL;
}

uint64_t UnpackSeq(uint64_t packed) {
  return packed & 0xFFFFFFFFULL;
}

PointerHitResult HitTestPointerWindowAtPoint(double x, double y) {
  PointerHitResult res;
  if (!std::isfinite(x) || !std::isfinite(y)) {
    res.ambiguous = true;
    return res;
  }
  std::unordered_set<int64_t> clickThroughIds;
  std::unordered_set<int64_t> interactiveIds;
  {
    std::lock_guard<std::mutex> olk(gOverlayWindowIdsMutex);
    clickThroughIds = gClickThroughOverlayWindowIds;
    interactiveIds = gInteractiveOverlayWindowIds;
  }
  const int32_t ownPid = static_cast<int32_t>(getpid());
  CFArrayRef winList = CGWindowListCopyWindowInfo(
      kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
      kCGNullWindowID);
  if (!winList) {
    res.ambiguous = true;
    return res;
  }
  bool matched = false;
  const CFIndex count = CFArrayGetCount(winList);
  for (CFIndex i = 0; i < count; ++i) {
    CFDictionaryRef w = static_cast<CFDictionaryRef>(CFArrayGetValueAtIndex(winList, i));
    if (!w || CFGetTypeID(w) != CFDictionaryGetTypeID()) continue;
    CFDictionaryRef boundsDict = static_cast<CFDictionaryRef>(CFDictionaryGetValue(w, kCGWindowBounds));
    CGRect rect = CGRectZero;
    if (!boundsDict || CFGetTypeID(boundsDict) != CFDictionaryGetTypeID() ||
        !CGRectMakeWithDictionaryRepresentation(boundsDict, &rect)) {
      continue;
    }
    if (!CGRectContainsPoint(rect, CGPointMake(x, y))) continue;

    CFNumberRef pidNum = static_cast<CFNumberRef>(CFDictionaryGetValue(w, kCGWindowOwnerPID));
    CFNumberRef widNum = static_cast<CFNumberRef>(CFDictionaryGetValue(w, kCGWindowNumber));
    CFNumberRef layerNum = static_cast<CFNumberRef>(CFDictionaryGetValue(w, kCGWindowLayer));
    CFNumberRef alphaNum = static_cast<CFNumberRef>(CFDictionaryGetValue(w, kCGWindowAlpha));
    int32_t wpid = 0;
    int64_t wnum = 0;
    int32_t layer = 0;
    double alpha = 1.0;
    if (pidNum && CFGetTypeID(pidNum) == CFNumberGetTypeID()) CFNumberGetValue(pidNum, kCFNumberSInt32Type, &wpid);
    if (widNum && CFGetTypeID(widNum) == CFNumberGetTypeID()) CFNumberGetValue(widNum, kCFNumberSInt64Type, &wnum);
    if (layerNum && CFGetTypeID(layerNum) == CFNumberGetTypeID()) CFNumberGetValue(layerNum, kCFNumberSInt32Type, &layer);
    if (alphaNum && CFGetTypeID(alphaNum) == CFNumberGetTypeID()) CFNumberGetValue(alphaNum, kCFNumberDoubleType, &alpha);

    // 1. Always skip our own click-through border/cursor overlay windows (clicks pass through to underlying windows).
    if (wnum > 0 && clickThroughIds.count(wnum) > 0) continue;
    // 2. Always match our own clickable HUD windows (Emergency Stop / Paused Action Bar) so clicking HUD
    //    NEVER drills down to a bound target window underneath!
    if (wnum > 0 && interactiveIds.count(wnum) > 0) {
      res.valid = true;
      res.pid = ownPid;
      res.windowId = wnum;
      matched = true;
      break;
    }
    // 3. Skip invisible / unregistered own floating overlays
    if (alpha <= 0.01) continue;
    if (wpid == ownPid && layer > 0) continue;

    if (layer == 0) {
      if (wpid > 0 && wnum > 0) {
        res.valid = true;
        res.pid = wpid;
        res.windowId = wnum;
      } else {
        res.ambiguous = true;
      }
      matched = true;
      break;
    }
    // 4. Visible floating/popup/menu/Dock/MenuBar windows (layer 1..101) of OTHER apps:
    //    match them instead of drilling through to a bound window underneath (skip full-screen system backdrops).
    if (layer > 0 && layer <= 101 && wpid > 0 && wnum > 0 &&
        rect.size.width > 1.0 && rect.size.height > 1.0) {
      const bool looksLikeFullscreenSystemLayer = (rect.size.width >= 1000.0 && rect.size.height >= 700.0 && layer >= 20);
      if (!looksLikeFullscreenSystemLayer) {
        res.valid = true;
        res.pid = wpid;
        res.windowId = wnum;
        matched = true;
        break;
      }
    }
  }
  CFRelease(winList);
  if (!matched && !res.ambiguous) {
    // CGWindowList succeeded and NO application window covers (x, y) (e.g. empty desktop wallpaper).
    res.valid = true;
    res.onEmptyDesktop = true;
    res.pid = 0;
    res.windowId = 0;
  }
  return res;
}

void ResetTakeoverQueuesLocked(uint64_t nextActiveGen = 0) {
  const uint64_t tail = gRawRingTail.load(std::memory_order_acquire);
  gRawRingHead.store(tail, std::memory_order_release);
  gResolvedSignals.clear();
  gResolvedActiveGen = nextActiveGen;
  gResolvedLatestSeq = 0;
  gRawRingOverflowGen.store(0, std::memory_order_release);
  gRawRingOverflowSeq.store(0, std::memory_order_release);
}

void DrainRawTakeoverSignalsLocked() {
  RawTakeoverSignal batch[kRawSignalRingCap];
  size_t count = 0;
  const uint64_t head = gRawRingHead.load(std::memory_order_relaxed);
  const uint64_t tail = gRawRingTail.load(std::memory_order_acquire);
  const uint64_t avail = tail >= head ? (tail - head) : 0;
  const size_t toRead = static_cast<size_t>(std::min<uint64_t>(avail, kRawSignalRingCap));
  for (size_t i = 0; i < toRead; ++i) {
    batch[count++] = gRawSignalRing[(head + i) % kRawSignalRingCap];
  }
  if (toRead > 0) {
    gRawRingHead.store(head + toRead, std::memory_order_release);
  }
  const uint64_t activeGen = gResolvedActiveGen;
  for (size_t i = 0; i < count; ++i) {
    const RawTakeoverSignal& raw = batch[i];
    // Strictly isolate cross-generation trailing raw signals from prior watch lifecycles!
    if (activeGen == 0 || raw.monitorGen != activeGen) {
      continue;
    }
    ResolvedTakeoverSignal rs;
    rs.seq = raw.seq;
    rs.monitorGen = raw.monitorGen;
    rs.eventUptimeRawNs = raw.eventUptimeRawNs;
    rs.kind = raw.kind;
    if (raw.kind == 2 || raw.kind == 3) {
      // Pointer click/scroll: event-time coordinates (raw.x, raw.y) were captured synchronously in EventTap!
      rs.hasPointerHit = true;
      if (raw.hasPoint && std::isfinite(raw.x) && std::isfinite(raw.y)) {
        const PointerHitResult hit = HitTestPointerWindowAtPoint(raw.x, raw.y);
        rs.hitValid = hit.valid && !hit.ambiguous;
        rs.hitAmbiguous = hit.ambiguous;
        rs.hitOnEmptyDesktop = hit.onEmptyDesktop;
        rs.hitPid = hit.pid;
        rs.hitWindowId = hit.windowId;
        rs.eventTimeTargetProven = rs.hitValid;
      } else {
        rs.hitValid = false;
        rs.hitAmbiguous = true;
        rs.eventTimeTargetProven = false;
      }
      const FocusedWindowIdResult fg = QueryFocusedWindowIdsThreadSafe(NowMs() + 120);
      rs.fgValid = fg.valid && fg.pid > 0;
      rs.fgAmbiguous = !rs.fgValid;
      rs.fgPid = fg.pid;
      rs.fgWindowId = fg.windowId;
      rs.fgDiagCode = fg.diagCode;
    } else {
      // macOS HID keyboard/modifier attribution:
      // - Keep eventTimeTargetProven=false for Audit 34/35 strict internal_acceptance conservative pause.
      // - Additionally corroborate event-time atomic gFocusTracker (frontmostPid + monotonic focusChangeSeq)
      //   against post-event focused window: if focusChangeSeq is UNCHANGED and fg.pid == raw.fgPidAtEvent,
      //   zero focus switch / A->C->A bounce occurred -> mark keyboardFocusStable=true so product_window
      //   sessions can accurately distinguish typing in another app vs typing in THIS bound window!
      rs.hasPointerHit = false;
      rs.eventTimeTargetProven = false;
      const FocusedWindowIdResult fg = QueryFocusedWindowIdsThreadSafe(NowMs() + 120);
      const uint64_t postFocusSeq = ReadTrackedFocusChangeSeqAtomic();
      rs.fgValid = fg.valid && fg.pid > 0;
      rs.fgAmbiguous = !rs.fgValid;
      rs.fgPid = fg.pid;
      rs.fgWindowId = fg.windowId;
      rs.fgDiagCode = fg.diagCode;
      rs.keyboardFocusStable = (
          raw.fgPidAtEvent > 0 &&
          raw.focusSeqAtEvent > 0 &&
          postFocusSeq == raw.focusSeqAtEvent &&
          rs.fgValid &&
          fg.pid == raw.fgPidAtEvent);
    }

    gResolvedSignals.push_back(rs);
    if (rs.seq > gResolvedLatestSeq) {
      gResolvedLatestSeq = rs.seq;
    }
    while (gResolvedSignals.size() > kResolvedSignalRingCap) {
      gResolvedSignals.pop_front();
    }
  }
}

void WakeSignalResolverNonBlocking() {
  const int fd = gSignalWakeWriteFd.load(std::memory_order_acquire);
  if (fd >= 0) {
    uint8_t b = 1;
    ssize_t ignored = write(fd, &b, 1);
    (void)ignored;
  }
}

// Wait-free, zero-heap, zero-lock SPSC push from MonitorTapCallback ONLY.
// - Watch OFF (gActiveWatchGen == 0): returns immediately without consuming sequence numbers!
// - Continuous mouse_move NEVER calls this and can NEVER overwrite critical signals!
void PushCriticalTakeoverSignalFromTap(int32_t kind, bool hasPoint, double x, double y) {
  const uint64_t wg = gActiveWatchGen.load(std::memory_order_acquire);
  if (wg == 0) {
    return;
  }
  if (gTapProducerGen != wg) {
    gTapProducerGen = wg;
    gTapProducerSeq = 0;
  }
  const uint64_t seq = ++gTapProducerSeq;
  const uint64_t tail = gRawRingTail.load(std::memory_order_relaxed);
  const uint64_t head = gRawRingHead.load(std::memory_order_acquire);
  if ((tail - head) >= kRawSignalRingCap) {
    // Bounded ring full: never overwrite older unconsumed signals; latch overflow for this watchGen!
    gRawRingOverflowGen.store(wg, std::memory_order_release);
    gRawRingOverflowSeq.store(seq, std::memory_order_release);
    gProducerState.store(PackGenSeq(wg, seq), std::memory_order_release);
    WakeSignalResolverNonBlocking();
    return;
  }
  RawTakeoverSignal& slot = gRawSignalRing[tail % kRawSignalRingCap];
  slot.seq = seq;
  slot.monitorGen = wg;
  slot.eventUptimeRawNs = NowUptimeRawNs();
  slot.kind = kind;
  slot.hasPoint = hasPoint;
  slot.x = x;
  slot.y = y;
  slot.fgPidAtEvent = ReadTrackedFrontmostPidAtomic();
  slot.focusSeqAtEvent = ReadTrackedFocusChangeSeqAtomic();
  gRawRingTail.store(tail + 1, std::memory_order_release);
  // Publish gProducerState AFTER slot & gRawRingTail so readers never observe seq before the slot is readable!
  gProducerState.store(PackGenSeq(wg, seq), std::memory_order_release);
  WakeSignalResolverNonBlocking();
}

void RememberCancelledScopedOpLocked(const std::string& opId) {
  if (opId.empty()) return;
  if (gCancelledScopedOpIds.insert(opId).second) {
    gCancelledScopedOpOrder.push_back(opId);
    while (gCancelledScopedOpOrder.size() > kMaxCancelledScopedOpIds) {
      gCancelledScopedOpIds.erase(gCancelledScopedOpOrder.front());
      gCancelledScopedOpOrder.pop_front();
    }
  }
}

void AbortAllScopedDirectUi() {
  std::lock_guard<std::mutex> slk(gScopedDirectUiMutex);
  gGlobalEmergencySeq.fetch_add(1, std::memory_order_acq_rel);
  for (auto& kv : gScopedDirectUiStates) {
    if (kv.second) {
      kv.second->cancelRequested.store(true, std::memory_order_release);
      int expected = static_cast<int>(DirectDispatchPhase::PreDispatch);
      kv.second->phase.compare_exchange_strong(
          expected, static_cast<int>(DirectDispatchPhase::AbortedBeforeDispatch), std::memory_order_acq_rel);
    }
  }
}

std::atomic<int64_t> gPreemptedUntilMs{0};
std::atomic<int64_t> gLastPreemptWallMs{0};
std::atomic<int32_t> gLastPreemptKind{0};  // 0=none,1=mouse_move,2=mouse_button,3=scroll,4=key,5=flags
std::atomic<uint64_t> gPreemptSeq{0};
std::atomic<uint64_t> gFaultSeq{0};

std::atomic<int64_t> gLastOwnEchoMs{0};
std::atomic<uint64_t> gMouseOwnEchoCount{0};
std::atomic<uint64_t> gKeyOwnEchoCount{0};
std::atomic<uint64_t> gExternalMouseEventCount{0};
std::atomic<uint64_t> gMonitorLifecycleSeq{0};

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
  uint64_t signalSeq = 0;
  uint64_t monitorGen = 0;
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

// Carbon/HIToolbox CarbonEventsCore.h annotates IsSecureEventInputEnabled() as "Not thread safe".
// Serialize all in-process calls across main thread and worker threads through a single mutex.
std::mutex gSecureInputQueryMutex;

bool QuerySecureEventInputEnabled() {
  std::lock_guard<std::mutex> lk(gSecureInputQueryMutex);
  return IsSecureEventInputEnabled();
}

struct ForegroundWindowInfo {
  bool valid = false;
  int32_t pid = 0;
  std::string appName;
  std::string bundleId;
  std::string title;
  int64_t windowId = 0;
};

struct MainThreadFocusTracker {
  std::atomic<bool> installed{false};
  std::atomic<int32_t> frontmostPid{0};
  std::atomic<bool> frontmostValid{false};
  std::atomic<bool> ownAppActive{false};
  std::atomic<int64_t> ownKeyWindowNumber{0};
  std::atomic<uint64_t> focusChangeSeq{0};
  std::atomic<int64_t> lastRefreshMs{0};
};

MainThreadFocusTracker gFocusTracker;

int32_t ReadTrackedFrontmostPidAtomic() {
  if (!gFocusTracker.frontmostValid.load(std::memory_order_acquire)) return 0;
  return gFocusTracker.frontmostPid.load(std::memory_order_acquire);
}

uint64_t ReadTrackedFocusChangeSeqAtomic() {
  return gFocusTracker.focusChangeSeq.load(std::memory_order_acquire);
}

// Accessed strictly on the macOS AppKit main thread only.
__strong id gWsActivateObserver = nil;
__strong id gWsDeactivateObserver = nil;
__strong id gAppBecomeActiveObserver = nil;
__strong id gAppResignActiveObserver = nil;
__strong id gWinBecomeKeyObserver = nil;
__strong id gWinResignKeyObserver = nil;

// Must only be called on the main thread (reads AppKit NSWorkspace / NSApp and publishes atomics).
void RefreshMainThreadFocusSnapshot(bool forceOwnResigned = false, int32_t activatedPidHint = 0) {
  if (![NSThread isMainThread]) return;
  @autoreleasepool {
    NSRunningApplication* front = [[NSWorkspace sharedWorkspace] frontmostApplication];
    int32_t fpid = front ? static_cast<int32_t>(front.processIdentifier) : 0;
    if (activatedPidHint > 0 && fpid <= 0) {
      fpid = activatedPidHint;
    }
    const int32_t selfPid = static_cast<int32_t>(getpid());
    const bool ownActive =
        !forceOwnResigned &&
        (fpid == selfPid) &&
        (activatedPidHint <= 0 || activatedPidHint == selfPid) &&
        (NSApp != nil ? ([NSApp isActive] == YES) : false);
    int64_t ownKeyWinNum = 0;
    if (ownActive && NSApp != nil) {
      NSWindow* keyWin = [NSApp keyWindow];
      if (keyWin && keyWin.windowNumber > 0) {
        ownKeyWinNum = static_cast<int64_t>(keyWin.windowNumber);
      }
    }
    const int32_t prevPid = gFocusTracker.frontmostPid.load(std::memory_order_relaxed);
    const bool prevValid = gFocusTracker.frontmostValid.load(std::memory_order_relaxed);
    const bool prevOwnActive = gFocusTracker.ownAppActive.load(std::memory_order_relaxed);
    const int64_t prevKeyWin = gFocusTracker.ownKeyWindowNumber.load(std::memory_order_relaxed);

    gFocusTracker.frontmostPid.store(fpid, std::memory_order_release);
    gFocusTracker.ownAppActive.store(ownActive, std::memory_order_release);
    gFocusTracker.ownKeyWindowNumber.store(ownKeyWinNum, std::memory_order_release);
    gFocusTracker.frontmostValid.store(fpid > 0, std::memory_order_release);
    gFocusTracker.lastRefreshMs.store(NowMs(), std::memory_order_release);
    if (!prevValid || prevPid != fpid || prevOwnActive != ownActive || prevKeyWin != ownKeyWinNum) {
      gFocusTracker.focusChangeSeq.fetch_add(1, std::memory_order_acq_rel);
    }
  }
}

void InstallMainThreadFocusObserverIfNeeded() {
  if (![NSThread isMainThread]) return;
  if (gFocusTracker.installed.load(std::memory_order_acquire)) return;
  @autoreleasepool {
    NSNotificationCenter* wsCenter = [[NSWorkspace sharedWorkspace] notificationCenter];
    NSNotificationCenter* appCenter = [NSNotificationCenter defaultCenter];
    if (wsCenter) {
      gWsActivateObserver = [wsCenter addObserverForName:NSWorkspaceDidActivateApplicationNotification
                                                  object:nil
                                                   queue:nil
                                              usingBlock:^(NSNotification* note) {
                                                NSRunningApplication* app = note.userInfo[NSWorkspaceApplicationKey];
                                                const int32_t apid = app ? static_cast<int32_t>(app.processIdentifier) : 0;
                                                RefreshMainThreadFocusSnapshot(false, apid);
                                              }];
      gWsDeactivateObserver = [wsCenter addObserverForName:NSWorkspaceDidDeactivateApplicationNotification
                                                    object:nil
                                                     queue:nil
                                                usingBlock:^(NSNotification* note) {
                                                  NSRunningApplication* app = note.userInfo[NSWorkspaceApplicationKey];
                                                  const bool ownDeactivated = app && static_cast<int32_t>(app.processIdentifier) == static_cast<int32_t>(getpid());
                                                  RefreshMainThreadFocusSnapshot(ownDeactivated, 0);
                                                }];
    }
    if (appCenter) {
      gAppBecomeActiveObserver = [appCenter addObserverForName:NSApplicationDidBecomeActiveNotification
                                                        object:nil
                                                         queue:nil
                                                    usingBlock:^(__unused NSNotification* note) {
                                                      RefreshMainThreadFocusSnapshot(false, 0);
                                                    }];
      gAppResignActiveObserver = [appCenter addObserverForName:NSApplicationDidResignActiveNotification
                                                        object:nil
                                                         queue:nil
                                                    usingBlock:^(__unused NSNotification* note) {
                                                      RefreshMainThreadFocusSnapshot(true, 0);
                                                    }];
      gWinBecomeKeyObserver = [appCenter addObserverForName:NSWindowDidBecomeKeyNotification
                                                     object:nil
                                                      queue:nil
                                                 usingBlock:^(__unused NSNotification* note) {
                                                   RefreshMainThreadFocusSnapshot(false, 0);
                                                 }];
      gWinResignKeyObserver = [appCenter addObserverForName:NSWindowDidResignKeyNotification
                                                     object:nil
                                                      queue:nil
                                                 usingBlock:^(__unused NSNotification* note) {
                                                   RefreshMainThreadFocusSnapshot(false, 0);
                                                 }];
    }
    if (gWsActivateObserver != nil && gWsDeactivateObserver != nil) {
      gFocusTracker.installed.store(true, std::memory_order_release);
      RefreshMainThreadFocusSnapshot(false, 0);
    }
  }
}

void RemoveMainThreadFocusObservers() {
  gFocusTracker.installed.store(false, std::memory_order_release);
  gFocusTracker.frontmostValid.store(false, std::memory_order_release);
  gFocusTracker.ownAppActive.store(false, std::memory_order_release);
  gFocusTracker.frontmostPid.store(0, std::memory_order_release);
  gFocusTracker.ownKeyWindowNumber.store(0, std::memory_order_release);
  if (![NSThread isMainThread]) return;
  @autoreleasepool {
    NSNotificationCenter* wsCenter = [[NSWorkspace sharedWorkspace] notificationCenter];
    NSNotificationCenter* appCenter = [NSNotificationCenter defaultCenter];
    if (wsCenter) {
      if (gWsActivateObserver) [wsCenter removeObserver:gWsActivateObserver];
      if (gWsDeactivateObserver) [wsCenter removeObserver:gWsDeactivateObserver];
    }
    if (appCenter) {
      if (gAppBecomeActiveObserver) [appCenter removeObserver:gAppBecomeActiveObserver];
      if (gAppResignActiveObserver) [appCenter removeObserver:gAppResignActiveObserver];
      if (gWinBecomeKeyObserver) [appCenter removeObserver:gWinBecomeKeyObserver];
      if (gWinResignKeyObserver) [appCenter removeObserver:gWinResignKeyObserver];
    }
    gWsActivateObserver = nil;
    gWsDeactivateObserver = nil;
    gAppBecomeActiveObserver = nil;
    gAppResignActiveObserver = nil;
    gWinBecomeKeyObserver = nil;
    gWinResignKeyObserver = nil;
  }
}

int64_t ResolvePublicCgWindowIdForAxWindow(int32_t pid, AXUIElementRef winEl);

// Must only be called on the main thread (reads local AppKit NSWorkspace / NSApp state; zero AX/WindowServer IPC).
ForegroundWindowInfo CaptureFrontmostAppSeedOnMainThread() {
  InstallMainThreadFocusObserverIfNeeded();
  RefreshMainThreadFocusSnapshot(false, 0);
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
    if (info.pid > 0 && info.pid == static_cast<int32_t>(getpid()) && NSApp != nil) {
      NSWindow* ownWin = [NSApp keyWindow] ?: [NSApp mainWindow];
      if (ownWin && ownWin.windowNumber > 0) {
        info.windowId = static_cast<int64_t>(ownWin.windowNumber);
      }
    }
  }
  return info;
}

// Thread-safe completion of foreground window ID & title via AX + CGWindowList (safe off AppKit main thread).
ForegroundWindowInfo CompleteForegroundWindowInfo(ForegroundWindowInfo info, bool axTrusted) {
  if (!info.valid || info.pid <= 0) {
    return info;
  }
  @autoreleasepool {
    // Prefer true focused window ID for multi-window apps (e.g. Chrome with 2+ windows or helper windows).
    // NEVER send synchronous Mach AX IPC to self (causes self-deadlock on main thread and self-window AX crash).
    if (info.pid != static_cast<int32_t>(getpid()) && axTrusted) {
      AXUIElementRef appEl = AXUIElementCreateApplication(static_cast<pid_t>(info.pid));
      if (appEl) {
        AXUIElementSetMessagingTimeout(appEl, 0.08f);
        CFTypeRef rawFocusedWin = nullptr;
        if (AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute, &rawFocusedWin) == kAXErrorSuccess &&
            rawFocusedWin && CFGetTypeID(rawFocusedWin) == AXUIElementGetTypeID()) {
          AXUIElementRef focusedWin = static_cast<AXUIElementRef>(rawFocusedWin);
          // CRITICAL: Bound messaging timeout on focusedWin itself (per AXUIElement.h, newly returned child
          // elements otherwise inherit the 6s global default).
          AXUIElementSetMessagingTimeout(focusedWin, 0.08f);
          const int64_t axWinId = ResolvePublicCgWindowIdForAxWindow(info.pid, focusedWin);
          if (axWinId > 0) {
            info.windowId = axWinId;
          }
          CFRelease(focusedWin);
        } else if (rawFocusedWin) {
          CFRelease(rawFocusedWin);
        }
        CFRelease(appEl);
      }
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
        if (!ownerPid || ownerPid.intValue != info.pid || (layer && layer.intValue != 0)) {
          continue;
        }
        NSNumber* alphaNum = w[(__bridge NSString*)kCGWindowAlpha];
        if (alphaNum && alphaNum.doubleValue <= 0.01) continue;
        NSDictionary* boundsDict = w[(__bridge NSString*)kCGWindowBounds];
        CGRect rect = CGRectZero;
        if (!boundsDict || !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)boundsDict, &rect) ||
            rect.size.width < 20.0 || rect.size.height < 20.0) {
          continue;
        }
        NSNumber* wid = w[(__bridge NSString*)kCGWindowNumber];
        NSString* wname = w[(__bridge NSString*)kCGWindowName];
        if (info.windowId > 0) {
          if (wid && wid.longLongValue == info.windowId) {
            if (wname && wname.length > 0) info.title = [wname UTF8String];
            break;
          }
        } else {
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

// Must only be called on the main thread (uses AppKit NSWorkspace).
ForegroundWindowInfo QueryForegroundWindow() {
  ForegroundWindowInfo seed = CaptureFrontmostAppSeedOnMainThread();
  if (!seed.valid) return seed;
  return CompleteForegroundWindowInfo(std::move(seed), AXIsProcessTrusted());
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

bool TrySampleCursorLocationDirect(double* outX, double* outY) {
  if (!outX || !outY) return false;
  CGEventRef ev = CGEventCreate(nullptr);
  if (!ev) return false;
  const CGPoint pt = CGEventGetLocation(ev);
  CFRelease(ev);
  if (!std::isfinite(pt.x) || !std::isfinite(pt.y)) return false;
  *outX = pt.x;
  *outY = pt.y;
  return true;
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
    const uint64_t prodPacked = gProducerState.load(std::memory_order_acquire);
    payload->preemptKind = PreemptKindToString(gLastPreemptKind.load(std::memory_order_acquire));
    payload->retryAfterMs = until > now ? (until - now) : 0;
    payload->monitorGen = gActiveWatchGen.load(std::memory_order_acquire);
    payload->signalSeq = (UnpackGen(prodPacked) == payload->monitorGen) ? UnpackSeq(prodPacked) : 0;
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
  gMonitorLifecycleSeq.fetch_add(1, std::memory_order_acq_rel);
  gActiveWatchGen.store(0, std::memory_order_release);
  gNextTakeoverGen.fetch_add(1, std::memory_order_acq_rel);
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
    gMonitorLifecycleSeq.fetch_add(1, std::memory_order_acq_rel);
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
  // Count ALL external mouse events lock-free BEFORE any preemption distance/threshold check (zero threshold change).
  if (type == kCGEventMouseMoved ||
      type == kCGEventLeftMouseDown ||
      type == kCGEventLeftMouseUp ||
      type == kCGEventRightMouseDown ||
      type == kCGEventRightMouseUp ||
      type == kCGEventOtherMouseDown ||
      type == kCGEventOtherMouseUp ||
      type == kCGEventLeftMouseDragged ||
      type == kCGEventRightMouseDragged ||
      type == kCGEventOtherMouseDragged ||
      type == kCGEventScrollWheel) {
    gExternalMouseEventCount.fetch_add(1, std::memory_order_relaxed);
    // Ephemeral instantaneous event point only (overwritten in-place, zero trajectory storage, non-blocking).
    const CGPoint evPt = CGEventGetLocation(event);
    gLastPhysEventX.store(evPt.x, std::memory_order_relaxed);
    gLastPhysEventY.store(evPt.y, std::memory_order_relaxed);
  }
  if (type == kCGEventKeyDown || type == kCGEventKeyUp) {
    PushCriticalTakeoverSignalFromTap(4, false, 0.0, 0.0);
    RecordUserPreemption(4, kKeyPreemptCooldownMs);
    return event;
  }
  if (type == kCGEventFlagsChanged) {
    PushCriticalTakeoverSignalFromTap(5, false, 0.0, 0.0);
    RecordUserPreemption(5, kKeyPreemptCooldownMs);
    return event;
  }
  if (type == kCGEventLeftMouseDown || type == kCGEventRightMouseDown || type == kCGEventOtherMouseDown) {
    const CGPoint clickPt = CGEventGetLocation(event);
    PushCriticalTakeoverSignalFromTap(2, true, clickPt.x, clickPt.y);
    RecordUserPreemption(2, kMousePreemptCooldownMs);
    return event;
  }
  if (type == kCGEventScrollWheel) {
    const CGPoint scrollPt = CGEventGetLocation(event);
    PushCriticalTakeoverSignalFromTap(3, true, scrollPt.x, scrollPt.y);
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

// Ordered, non-blocking teardown of BOTH gMonitorThread (producer) and gSignalResolverThread (consumer)
// plus pipe FDs and takeover watch generation. Caller MUST hold gMonitorLifecycleMutex.
void TeardownMonitorThreadsLocked() {
  gStopMonitorRequested.store(true, std::memory_order_release);
  gActiveWatchGen.store(0, std::memory_order_release);
  gNextTakeoverGen.fetch_add(1, std::memory_order_acq_rel);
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
  WakeSignalResolverNonBlocking();
  if (gSignalResolverThread.joinable()) {
    gSignalResolverThread.join();
  }
  gSignalWakeWriteFd.store(-1, std::memory_order_release);
  if (gSignalWakePipe[0] >= 0) {
    close(gSignalWakePipe[0]);
    gSignalWakePipe[0] = -1;
  }
  if (gSignalWakePipe[1] >= 0) {
    close(gSignalWakePipe[1]);
    gSignalWakePipe[1] = -1;
  }
  gMonitorLifecycleSeq.fetch_add(1, std::memory_order_acq_rel);
  {
    std::lock_guard<std::mutex> rlk(gTakeoverResolveMutex);
    ResetTakeoverQueuesLocked(0);
  }
  gMonitorRunning.store(false, std::memory_order_release);
  gTapEnabled.store(false, std::memory_order_release);
  gTapHealthy.store(false, std::memory_order_release);
}

bool StopMonitorInternal(uint64_t expectedOpSeq = 0) {
  std::lock_guard<std::mutex> lk(gMonitorLifecycleMutex);
  if (expectedOpSeq != 0 && gMonitorOpSeq.load(std::memory_order_acquire) != expectedOpSeq) {
    // Superseded by a newer StartMonitor/StopMonitor queued on the main thread; do NOT tear down newer monitor.
    return false;
  }
  TeardownMonitorThreadsLocked();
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
  TeardownMonitorThreadsLocked();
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

  if (pipe(gSignalWakePipe) != 0) {
    gFaultListenerLost.store(true, std::memory_order_release);
    return false;
  }
  if (fcntl(gSignalWakePipe[0], F_SETFL, O_NONBLOCK) != 0 ||
      fcntl(gSignalWakePipe[1], F_SETFL, O_NONBLOCK) != 0 ||
      fcntl(gSignalWakePipe[0], F_SETFD, FD_CLOEXEC) != 0 ||
      fcntl(gSignalWakePipe[1], F_SETFD, FD_CLOEXEC) != 0) {
    close(gSignalWakePipe[0]);
    close(gSignalWakePipe[1]);
    gSignalWakePipe[0] = -1;
    gSignalWakePipe[1] = -1;
    gFaultListenerLost.store(true, std::memory_order_release);
    return false;
  }
  gSignalWakeWriteFd.store(gSignalWakePipe[1], std::memory_order_release);
  const int readFd = gSignalWakePipe[0];
  gSignalResolverThread = std::thread([readFd]() {
    while (!gStopMonitorRequested.load(std::memory_order_acquire)) {
      struct pollfd pfd{};
      pfd.fd = readFd;
      pfd.events = POLLIN;
      int rc = poll(&pfd, 1, 200);
      if (rc > 0 && (pfd.revents & POLLIN)) {
        uint8_t drainBuf[64];
        while (read(readFd, drainBuf, sizeof(drainBuf)) > 0) {
        }
      }
      if (gStopMonitorRequested.load(std::memory_order_acquire)) break;
      if (gRawRingTail.load(std::memory_order_acquire) != gRawRingHead.load(std::memory_order_relaxed)) {
        std::lock_guard<std::mutex> rlk(gTakeoverResolveMutex);
        DrainRawTakeoverSignalsLocked();
      }
    }
  });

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
    gMonitorLifecycleSeq.fetch_add(1, std::memory_order_acq_rel);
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
  const bool startedOk = initState->done && initState->ok;
  ilk.unlock();
  if (!startedOk) {
    // Full failure recovery: stop & join BOTH gMonitorThread and gSignalResolverThread + close pipes cleanly!
    TeardownMonitorThreadsLocked();
    gFaultListenerLost.store(true, std::memory_order_release);
  }
  return startedOk;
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
  if (isKeyboard && QuerySecureEventInputEnabled()) return EchoStatus::SecureInputActive;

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
  std::string cbDiagnosticStage;
  std::string cbDiagnosticAxError;
  bool cbHasMatchedTarget = false;
  int32_t cbMatchedPid = 0;
  std::string cbMatchedWindowTitle;
  std::string cbMatchedWindowIdentifier;
  std::string cbMatchedElementTitle;
  std::string cbMatchedElementIdentifier;
  std::string cbMatchedRole;

  // Strict 8-key pointerObservation (only populated for internal experimental checkbox operations)
  bool hasPointerObservation = false;
  bool ptrObservationValid = false;
  bool ptrWindowComplete = false;
  std::vector<std::string> ptrInvalidReasons;
  uint64_t ptrExternalMouseEvents = 0;
  uint64_t ptrOwnMouseEchoEvents = 0;
  uint64_t ptrControlEpochDelta = 0;
  double ptrNetCursorDisplacement = 0.0;

  // Read-only lossless CLOCK_UPTIME_RAW worker timing evidence (internal diagnostic only)
  bool hasWorkerTiming = false;
  uint64_t workerEnterNs = 0;
  uint64_t workerExitNs = 0;
  uint64_t workerDispatchStartNs = 0;
  uint64_t workerDispatchEndNs = 0;
};

void PushUniqueReason(std::vector<std::string>* reasons, const std::string& reason) {
  if (!reasons || reason.empty()) return;
  if (std::find(reasons->begin(), reasons->end(), reason) == reasons->end()) {
    reasons->push_back(reason);
  }
}

void SetInvalidPointerObservation(WorkerResult* r, const std::vector<std::string>& reasons) {
  if (!r) return;
  r->hasPointerObservation = true;
  r->ptrObservationValid = false;
  r->ptrWindowComplete = false;
  r->ptrInvalidReasons.clear();
  for (const auto& reason : reasons) {
    PushUniqueReason(&r->ptrInvalidReasons, reason);
  }
  if (r->ptrInvalidReasons.empty()) {
    r->ptrInvalidReasons.push_back("window_incomplete");
  }
  r->ptrExternalMouseEvents = 0;
  r->ptrOwnMouseEchoEvents = 0;
  r->ptrControlEpochDelta = 0;
  r->ptrNetCursorDisplacement = 0.0;
}

std::string MapCheckboxErrorCodeToPointerReason(const std::string& errorCode) {
  if (errorCode == "accessibility_denied") return "permission_missing";
  if (errorCode == "input_listener_unavailable") {
    return gFaultListenerLost.load(std::memory_order_acquire) ? "listener_faulted" : "listener_unhealthy";
  }
  if (errorCode == "operation_timeout") return "timeout";
  if (errorCode == "cancelled" || errorCode == "interrupted_by_user") return "cancelled";
  if (errorCode == "native_exception") return "exception";
  return "window_incomplete";
}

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

  if (QuerySecureEventInputEnabled()) {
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
  if (!r.cbDiagnosticStage.empty()) SetPropString(env, obj, "diagnosticStage", r.cbDiagnosticStage);
  if (!r.cbDiagnosticAxError.empty()) SetPropString(env, obj, "diagnosticAxError", r.cbDiagnosticAxError);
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
  if (r.hasPointerObservation) {
    napi_value po;
    napi_create_object(env, &po);
    SetPropInt32(env, po, "version", 1);
    SetPropBool(env, po, "observationValid", r.ptrObservationValid);
    SetPropBool(env, po, "windowComplete", r.ptrWindowComplete);
    napi_set_named_property(env, po, "invalidReasons", MakeStringArray(env, r.ptrInvalidReasons));
    if (r.ptrObservationValid) {
      SetPropInt64(env, po, "observedExternalMouseEvents", static_cast<int64_t>(r.ptrExternalMouseEvents));
      SetPropInt64(env, po, "observedOwnMouseEchoEvents", static_cast<int64_t>(r.ptrOwnMouseEchoEvents));
      SetPropInt64(env, po, "controlEpochDelta", static_cast<int64_t>(r.ptrControlEpochDelta));
      SetPropDouble(env, po, "netCursorDisplacement", r.ptrNetCursorDisplacement);
    } else {
      napi_value nullVal;
      napi_get_null(env, &nullVal);
      napi_set_named_property(env, po, "observedExternalMouseEvents", nullVal);
      napi_set_named_property(env, po, "observedOwnMouseEchoEvents", nullVal);
      napi_set_named_property(env, po, "controlEpochDelta", nullVal);
      napi_set_named_property(env, po, "netCursorDisplacement", nullVal);
    }
    napi_set_named_property(env, obj, "pointerObservation", po);
  } else {
    napi_value po;
    napi_create_object(env, &po);
    SetPropInt32(env, po, "version", 1);
    SetPropBool(env, po, "observationValid", false);
    SetPropBool(env, po, "windowComplete", false);
    std::vector<std::string> reasons;
    reasons.push_back(MapCheckboxErrorCodeToPointerReason(r.errorCode));
    napi_set_named_property(env, po, "invalidReasons", MakeStringArray(env, reasons));
    napi_value nullVal;
    napi_get_null(env, &nullVal);
    napi_set_named_property(env, po, "observedExternalMouseEvents", nullVal);
    napi_set_named_property(env, po, "observedOwnMouseEchoEvents", nullVal);
    napi_set_named_property(env, po, "controlEpochDelta", nullVal);
    napi_set_named_property(env, po, "netCursorDisplacement", nullVal);
    napi_set_named_property(env, obj, "pointerObservation", po);
  }
  if (r.hasWorkerTiming && r.workerEnterNs > 0 && r.workerExitNs >= r.workerEnterNs) {
    napi_value wt;
    napi_create_object(env, &wt);
    SetPropString(env, wt, "clockSource", "darwin_clock_uptime_raw_ns");
    SetPropString(env, wt, "enterNs", std::to_string(r.workerEnterNs));
    SetPropString(env, wt, "exitNs", std::to_string(r.workerExitNs));
    if (r.workerDispatchStartNs > 0) {
      SetPropString(env, wt, "dispatchStartNs", std::to_string(r.workerDispatchStartNs));
    }
    if (r.workerDispatchEndNs > 0) {
      SetPropString(env, wt, "dispatchEndNs", std::to_string(r.workerDispatchEndNs));
    } else {
      napi_value nullVal;
      napi_get_null(env, &nullVal);
      napi_set_named_property(env, wt, "dispatchStartNs", nullVal);
    }
    napi_set_named_property(env, obj, "workerTiming", wt);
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
  if (payload->monitorGen > 0) SetPropInt64(env, obj, "monitorGen", static_cast<int64_t>(payload->monitorGen));
  if (payload->signalSeq > 0) SetPropInt64(env, obj, "signalSeq", static_cast<int64_t>(payload->signalSeq));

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

template <typename T>
struct CustomAsyncTaskData {
  napi_async_work work = nullptr;
  napi_deferred deferred = nullptr;
  uint64_t expectedCancelSeq = 0;
  std::function<T(uint64_t)> execute;
  std::function<napi_value(napi_env, const T&)> toJs;
  T result{};
  bool threw = false;
  std::string exceptionMsg;
};

template <typename T>
void CustomAsyncExecuteCb(napi_env /*env*/, void* data) {
  auto* task = static_cast<CustomAsyncTaskData<T>*>(data);
  if (!task || !task->execute) return;
  try {
    task->result = task->execute(task->expectedCancelSeq);
  } catch (const std::exception& ex) {
    task->threw = true;
    task->exceptionMsg = ex.what();
  } catch (...) {
    task->threw = true;
    task->exceptionMsg = "Unknown exception in macOS computer-use worker";
  }
}

template <typename T>
void CustomAsyncCompleteCb(napi_env env, napi_status status, void* data) {
  std::unique_ptr<CustomAsyncTaskData<T>> task(static_cast<CustomAsyncTaskData<T>*>(data));
  if (!task) return;
  if (task->work) {
    napi_delete_async_work(env, task->work);
    task->work = nullptr;
  }
  if (status == napi_cancelled) {
    napi_resolve_deferred(env, task->deferred, MakeErrorResult(env, "cancelled", "Async task cancelled."));
    return;
  }
  if (task->threw) {
    napi_resolve_deferred(env, task->deferred, MakeErrorResult(env, "native_exception", task->exceptionMsg));
    return;
  }
  napi_resolve_deferred(env, task->deferred, task->toJs(env, task->result));
}

template <typename T>
napi_value ScheduleCustomAsyncWork(
    napi_env env,
    const char* name,
    std::function<T(uint64_t)> executeFn,
    std::function<napi_value(napi_env, const T&)> toJsFn) {
  auto* task = new CustomAsyncTaskData<T>();
  task->expectedCancelSeq = gCancelSeq.load(std::memory_order_acquire);
  task->execute = std::move(executeFn);
  task->toJs = std::move(toJsFn);

  napi_value promise = nullptr;
  if (napi_create_promise(env, &task->deferred, &promise) != napi_ok) {
    delete task;
    return MakeErrorResult(env, "native_async_schedule_failed", "Failed to create N-API promise.");
  }

  napi_value resourceName = nullptr;
  if (napi_create_string_utf8(env, name, NAPI_AUTO_LENGTH, &resourceName) != napi_ok ||
      napi_create_async_work(
          env, nullptr, resourceName, CustomAsyncExecuteCb<T>, CustomAsyncCompleteCb<T>, task, &task->work) != napi_ok) {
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

// Dedicated GCD concurrent queue async work runner (isolated from Node/Electron's default 4-thread libuv pool!)
// Prevents concurrent captureWindow / inspectWindowAxTree / queryWindowsVisibility / fs I/O from starving
// latency-sensitive scoped AX actions. Uses 1-shot N-API threadsafe function for safe main-thread promise settlement.
template <typename T>
struct DedicatedAsyncTaskData {
  napi_deferred deferred = nullptr;
  napi_threadsafe_function tsfn = nullptr;
  uint64_t expectedCancelSeq = 0;
  std::function<T(uint64_t)> execute;
  std::function<napi_value(napi_env, const T&)> toJs;
  T result{};
  bool threw = false;
  std::string exceptionMsg;
};

template <typename T>
void DedicatedAsyncCompleteCb(napi_env env, napi_value /*jsCb*/, void* /*context*/, void* data) {
  std::unique_ptr<DedicatedAsyncTaskData<T>> task(static_cast<DedicatedAsyncTaskData<T>*>(data));
  if (!task || !env || !task->deferred) return;
  if (task->threw) {
    napi_resolve_deferred(env, task->deferred, MakeErrorResult(env, "native_exception", task->exceptionMsg));
    return;
  }
  napi_resolve_deferred(env, task->deferred, task->toJs(env, task->result));
}

template <typename T>
napi_value ScheduleDedicatedAsyncWork(
    napi_env env,
    const char* name,
    std::function<T(uint64_t)> executeFn,
    std::function<napi_value(napi_env, const T&)> toJsFn) {
  auto* task = new DedicatedAsyncTaskData<T>();
  task->expectedCancelSeq = gCancelSeq.load(std::memory_order_acquire);
  task->execute = std::move(executeFn);
  task->toJs = std::move(toJsFn);

  napi_value promise = nullptr;
  if (napi_create_promise(env, &task->deferred, &promise) != napi_ok) {
    delete task;
    return MakeErrorResult(env, "native_async_schedule_failed", "Failed to create N-API promise.");
  }

  napi_value resourceName = nullptr;
  if (napi_create_string_utf8(env, name, NAPI_AUTO_LENGTH, &resourceName) != napi_ok ||
      napi_create_threadsafe_function(
          env,
          nullptr,
          nullptr,
          resourceName,
          1,
          1,
          nullptr,
          nullptr,
          nullptr,
          DedicatedAsyncCompleteCb<T>,
          &task->tsfn) != napi_ok) {
    napi_deferred d = task->deferred;
    delete task;
    napi_resolve_deferred(env, d, MakeErrorResult(env, "native_async_schedule_failed", "Failed to create dedicated async TSFN."));
    return promise;
  }

  napi_threadsafe_function tsfn = task->tsfn;
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
    @autoreleasepool {
      try {
        task->result = task->execute(task->expectedCancelSeq);
      } catch (const std::exception& ex) {
        task->threw = true;
        task->exceptionMsg = ex.what();
      } catch (...) {
        task->threw = true;
        task->exceptionMsg = "Unknown exception in macOS dedicated computer-use worker";
      }
      const napi_status st = napi_call_threadsafe_function(tsfn, task, napi_tsfn_blocking);
      if (st != napi_ok) {
        delete task;
      }
      napi_release_threadsafe_function(tsfn, napi_tsfn_release);
    }
  });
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

SelfSigningInfo QuerySelfSigningInfoUncached() {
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

// Own process code-signing identity is immutable for the lifetime of this PID; cache once to avoid
// repeated Security.framework IPC on main-thread status reads.
SelfSigningInfo QuerySelfSigningInfo() {
  static const SelfSigningInfo kCached = QuerySelfSigningInfoUncached();
  return kCached;
}

struct ProcessIdentityInfo {
  pid_t pid = 0;
  pid_t responsiblePid = -1;
  std::string processPath;
  std::string responsiblePath;
  SelfSigningInfo signing;
};

ProcessIdentityInfo QueryProcessIdentityUncached() {
  ProcessIdentityInfo ident;
  ident.pid = getpid();
  ident.responsiblePid = QueryResponsiblePid(ident.pid);
  ident.processPath = QueryPidPath(ident.pid);
  ident.responsiblePath = QueryPidPath(ident.responsiblePid);
  ident.signing = QuerySelfSigningInfo();
  return ident;
}

// Own PID, responsible PID, executable paths, and code signature are immutable for the lifetime of this process.
const ProcessIdentityInfo& QueryProcessIdentity() {
  static const ProcessIdentityInfo kCached = QueryProcessIdentityUncached();
  return kCached;
}

struct StatusSnapshotData {
  ProcessIdentityInfo identity;
  bool accessibilityGranted = false;
  bool screenRecordingGranted = false;
  bool listenAccessGranted = false;
  bool secureInputActive = false;
  bool sessionLocked = false;
  bool onConsole = true;
  bool includeCursor = false;
  double cursorX = 0.0;
  double cursorY = 0.0;
  bool monitorRunning = false;
  bool listenerHealthy = false;
  bool faultListenerLost = false;
  int64_t monitorGen = 0;
  int64_t activeWatchGen = 0;
  int64_t controlEpoch = 1;
  int64_t cooldownRemainingMs = 0;
  int64_t lastPreemptAtMs = 0;
  std::string lastPreemptKind = "none";
  int64_t mouseOwnEchoCount = 0;
  int64_t keyOwnEchoCount = 0;
  bool includeForegroundWindow = false;
  ForegroundWindowInfo foregroundWindow;
};

StatusSnapshotData CollectStatusSnapshot(
    bool includeForegroundWindow,
    bool includeCursor,
    ForegroundWindowInfo fgSeed) {
  StatusSnapshotData data;
  data.identity = QueryProcessIdentity();
  data.accessibilityGranted = AXIsProcessTrusted();
  data.screenRecordingGranted = CGPreflightScreenCaptureAccess();
  data.secureInputActive = QuerySecureEventInputEnabled();
  const SessionState sess = QuerySessionState();
  data.sessionLocked = sess.screenLocked || !sess.onConsole;
  data.onConsole = sess.onConsole;
  const IOHIDAccessType listenAccess = IOHIDCheckAccess(kIOHIDRequestTypeListenEvent);
  data.listenAccessGranted = (listenAccess == kIOHIDAccessTypeGranted);
  data.includeCursor = includeCursor;
  if (includeCursor) {
    const CGPoint cursor = GetCurrentCursorLocation();
    data.cursorX = cursor.x;
    data.cursorY = cursor.y;
  }
  data.includeForegroundWindow = includeForegroundWindow;
  if (includeForegroundWindow) {
    data.foregroundWindow = CompleteForegroundWindowInfo(std::move(fgSeed), data.accessibilityGranted);
  }

  const int64_t now = NowMs();
  const int64_t until = gPreemptedUntilMs.load(std::memory_order_acquire);
  data.cooldownRemainingMs = until > now ? (until - now) : 0;
  data.monitorRunning = gMonitorRunning.load(std::memory_order_acquire);
  data.listenerHealthy = IsMonitorHealthyNow();
  data.faultListenerLost = gFaultListenerLost.load(std::memory_order_acquire);
  data.monitorGen = static_cast<int64_t>(gMonitorLifecycleSeq.load(std::memory_order_acquire));
  data.activeWatchGen = static_cast<int64_t>(gActiveWatchGen.load(std::memory_order_acquire));
  data.controlEpoch = static_cast<int64_t>(gControlEpoch.load(std::memory_order_acquire));
  data.lastPreemptAtMs = gLastPreemptWallMs.load(std::memory_order_relaxed);
  data.lastPreemptKind = PreemptKindToString(gLastPreemptKind.load(std::memory_order_acquire));
  data.mouseOwnEchoCount = static_cast<int64_t>(gMouseOwnEchoCount.load(std::memory_order_relaxed));
  data.keyOwnEchoCount = static_cast<int64_t>(gKeyOwnEchoCount.load(std::memory_order_relaxed));
  return data;
}

napi_value StatusSnapshotToJsObject(napi_env env, const StatusSnapshotData& data) {
  napi_value obj;
  napi_create_object(env, &obj);
  SetPropBool(env, obj, "ok", true);
  SetPropInt32(env, obj, "abiVersion", kNativeAbiVersion);
  SetPropString(env, obj, "platform", "darwin");
  SetPropInt32(env, obj, "pid", static_cast<int32_t>(data.identity.pid));
  SetPropString(env, obj, "processPath", data.identity.processPath);
  SetPropInt32(env, obj, "responsiblePid", static_cast<int32_t>(data.identity.responsiblePid));
  SetPropString(env, obj, "responsiblePath", data.identity.responsiblePath);
  SetPropBool(env, obj, "accessibilityGranted", data.accessibilityGranted);
  SetPropBool(env, obj, "screenRecordingGranted", data.screenRecordingGranted);
  SetPropBool(env, obj, "listenAccessGranted", data.listenAccessGranted);
  SetPropBool(env, obj, "secureInputActive", data.secureInputActive);
  SetPropBool(env, obj, "sessionLocked", data.sessionLocked);
  SetPropBool(env, obj, "onConsole", data.onConsole);
  SetPropBool(env, obj, "signingInspected", data.identity.signing.inspected);
  SetPropBool(env, obj, "isAdHocSigned", data.identity.signing.isAdHocSigned);
  SetPropString(env, obj, "teamId", data.identity.signing.teamId);
  SetPropString(env, obj, "signingIdentifier", data.identity.signing.identifier);
  if (data.includeCursor) {
    SetPropDouble(env, obj, "cursorX", data.cursorX);
    SetPropDouble(env, obj, "cursorY", data.cursorY);
  }
  SetPropBool(env, obj, "monitorRunning", data.monitorRunning);
  SetPropBool(env, obj, "listenerHealthy", data.listenerHealthy);
  SetPropBool(env, obj, "faultListenerLost", data.faultListenerLost);
  SetPropInt64(env, obj, "monitorGen", data.monitorGen);
  SetPropInt64(env, obj, "activeWatchGen", data.activeWatchGen);
  SetPropBool(env, obj, "scopedTakeoverSignalsSupported", true);
  SetPropBool(env, obj, "keyboardEventTimeTargetProven", false);
  SetPropInt64(env, obj, "controlEpoch", data.controlEpoch);
  SetPropInt64(env, obj, "cooldownRemainingMs", data.cooldownRemainingMs);
  SetPropInt64(env, obj, "lastPreemptAtMs", data.lastPreemptAtMs);
  SetPropString(env, obj, "lastPreemptKind", data.lastPreemptKind);
  SetPropInt64(env, obj, "mouseOwnEchoCount", data.mouseOwnEchoCount);
  SetPropInt64(env, obj, "keyOwnEchoCount", data.keyOwnEchoCount);
  SetPropInt64(env, obj, "ownEchoCount", data.mouseOwnEchoCount + data.keyOwnEchoCount);
  if (data.includeForegroundWindow) {
    napi_set_named_property(env, obj, "foregroundWindow", MakeForegroundWindowObj(env, data.foregroundWindow));
  } else {
    napi_value nullVal;
    napi_get_null(env, &nullVal);
    napi_set_named_property(env, obj, "foregroundWindow", nullVal);
  }
  return obj;
}

void ParseStatusOptions(
    napi_env env,
    napi_callback_info info,
    bool defaultIncludeForegroundWindow,
    bool defaultIncludeCursor,
    bool* outIncludeForegroundWindow,
    bool* outIncludeCursor) {
  bool includeFg = defaultIncludeForegroundWindow;
  bool includeCur = defaultIncludeCursor;
  size_t argc = 1;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) == napi_ok && argc >= 1) {
    napi_valuetype vt = napi_undefined;
    if (napi_typeof(env, argv[0], &vt) == napi_ok && vt == napi_object) {
      napi_value fgVal = nullptr;
      if (napi_get_named_property(env, argv[0], "includeForegroundWindow", &fgVal) == napi_ok && fgVal) {
        napi_valuetype fvt = napi_undefined;
        if (napi_typeof(env, fgVal, &fvt) == napi_ok && fvt == napi_boolean) {
          napi_get_value_bool(env, fgVal, &includeFg);
        }
      }
      napi_value curVal = nullptr;
      if (napi_get_named_property(env, argv[0], "includeCursor", &curVal) == napi_ok && curVal) {
        napi_valuetype cvt = napi_undefined;
        if (napi_typeof(env, curVal, &cvt) == napi_ok && cvt == napi_boolean) {
          napi_get_value_bool(env, curVal, &includeCur);
        }
      }
    }
  }
  *outIncludeForegroundWindow = includeFg;
  *outIncludeCursor = includeCur;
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

napi_value GetProcessIdentityApi(napi_env env, napi_callback_info /*info*/) {
  const ProcessIdentityInfo& ident = QueryProcessIdentity();
  napi_value obj;
  napi_create_object(env, &obj);
  SetPropBool(env, obj, "ok", true);
  SetPropInt32(env, obj, "abiVersion", kNativeAbiVersion);
  SetPropString(env, obj, "platform", "darwin");
  SetPropInt32(env, obj, "pid", static_cast<int32_t>(ident.pid));
  SetPropString(env, obj, "processPath", ident.processPath);
  SetPropInt32(env, obj, "responsiblePid", static_cast<int32_t>(ident.responsiblePid));
  SetPropString(env, obj, "responsiblePath", ident.responsiblePath);
  SetPropBool(env, obj, "signingInspected", ident.signing.inspected);
  SetPropBool(env, obj, "isAdHocSigned", ident.signing.isAdHocSigned);
  SetPropString(env, obj, "teamId", ident.signing.teamId);
  SetPropString(env, obj, "signingIdentifier", ident.signing.identifier);
  return obj;
}

napi_value GetStatus(napi_env env, napi_callback_info info) {
  bool includeFg = true;
  bool includeCur = true;
  ParseStatusOptions(env, info, true, true, &includeFg, &includeCur);
  ForegroundWindowInfo fgSeed;
  if (includeFg) {
    fgSeed = CaptureFrontmostAppSeedOnMainThread();
  }
  const StatusSnapshotData data = CollectStatusSnapshot(includeFg, includeCur, std::move(fgSeed));
  return StatusSnapshotToJsObject(env, data);
}

// Non-blocking off-main-thread live permission / session / security / monitor status probe.
// Moves all synchronous TCC (AXIsProcessTrusted, CGPreflightScreenCaptureAccess, IOHIDCheckAccess),
// WindowServer (CGSessionCopyCurrentDictionary, CGWindowListCopyWindowInfo), and AX IPC off CrBrowserMain.
napi_value GetStatusAsyncApi(napi_env env, napi_callback_info info) {
  bool includeFg = false;
  bool includeCur = true;
  ParseStatusOptions(env, info, false, true, &includeFg, &includeCur);
  ForegroundWindowInfo fgSeed;
  if (includeFg) {
    fgSeed = CaptureFrontmostAppSeedOnMainThread();
  }
  // Ensure static process identity is initialized safely before/on worker; std::static init is C++11 thread-safe.
  return ScheduleDedicatedAsyncWork<StatusSnapshotData>(
      env,
      "computer_use_get_status_async",
      [includeFg, includeCur, fgSeed = std::move(fgSeed)](uint64_t) mutable -> StatusSnapshotData {
        return CollectStatusSnapshot(includeFg, includeCur, std::move(fgSeed));
      },
      [](napi_env env, const StatusSnapshotData& data) -> napi_value {
        return StatusSnapshotToJsObject(env, data);
      });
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

// Ephemeral hit-test of the layer-0 onscreen window under the instantaneous physical pointer location.
// Runs off EventTapCallback; returns ONLY { valid, pid, window_id, ambiguous } — zero trajectory or other-window text!
napi_value GetPointerTargetWindowApi(napi_env env, napi_callback_info /*info*/) {
  double x = gLastPhysEventX.load(std::memory_order_relaxed);
  double y = gLastPhysEventY.load(std::memory_order_relaxed);
  if (!std::isfinite(x) || !std::isfinite(y)) {
    if (!TrySampleCursorLocationDirect(&x, &y)) {
      napi_value res = MakeOkResult(env);
      napi_value wobj;
      napi_create_object(env, &wobj);
      SetPropBool(env, wobj, "valid", false);
      SetPropBool(env, wobj, "ambiguous", false);
      napi_set_named_property(env, res, "pointerWindow", wobj);
      return res;
    }
  }
  const PointerHitResult hit = HitTestPointerWindowAtPoint(x, y);
  napi_value res = MakeOkResult(env);
  napi_value wobj;
  napi_create_object(env, &wobj);
  SetPropBool(env, wobj, "valid", hit.valid && !hit.ambiguous);
  SetPropBool(env, wobj, "ambiguous", hit.ambiguous);
  SetPropInt32(env, wobj, "pid", hit.pid);
  SetPropInt64(env, wobj, "window_id", hit.windowId);
  napi_set_named_property(env, res, "pointerWindow", wobj);
  return res;
}

napi_value SetScopedTakeoverWatchApi(napi_env env, napi_callback_info info) {
  InstallMainThreadFocusObserverIfNeeded();
  RefreshMainThreadFocusSnapshot(false, 0);
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  bool active = false;
  if (argc >= 1) {
    napi_valuetype vt = napi_undefined;
    napi_typeof(env, argv[0], &vt);
    if (vt == napi_boolean) {
      napi_get_value_bool(env, argv[0], &active);
    }
  }
  uint64_t gen = 0;
  uint64_t latestSeq = 0;
  {
    std::lock_guard<std::mutex> rlk(gTakeoverResolveMutex);
    if (active) {
      gen = gActiveWatchGen.load(std::memory_order_acquire);
      if (gen == 0) {
        gen = gNextTakeoverGen.fetch_add(1, std::memory_order_acq_rel) + 1;
        ResetTakeoverQueuesLocked(gen);
        gActiveWatchGen.store(gen, std::memory_order_release);
      }
      DrainRawTakeoverSignalsLocked();
      const uint64_t prod = gProducerState.load(std::memory_order_acquire);
      const uint64_t prodSeq = (UnpackGen(prod) == gen) ? UnpackSeq(prod) : 0;
      latestSeq = std::max(gResolvedLatestSeq, prodSeq);
    } else {
      gActiveWatchGen.store(0, std::memory_order_release);
      gNextTakeoverGen.fetch_add(1, std::memory_order_acq_rel);
      ResetTakeoverQueuesLocked(0);
      gen = 0;
      latestSeq = 0;
    }
  }
  napi_value res = MakeOkResult(env);
  SetPropBool(env, res, "watchActive", gen != 0);
  SetPropInt64(env, res, "monitorGen", static_cast<int64_t>(gen));
  SetPropInt64(env, res, "latestSeq", static_cast<int64_t>(latestSeq));
  return res;
}

napi_value DrainTakeoverSignalsApi(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  int64_t afterSeqRaw = 0;
  int64_t expectedGenRaw = 0;
  bool activateWatch = false;
  if (argc >= 1) {
    napi_valuetype vt = napi_undefined;
    napi_typeof(env, argv[0], &vt);
    if (vt == napi_number) napi_get_value_int64(env, argv[0], &afterSeqRaw);
  }
  if (argc >= 2) {
    napi_valuetype vt = napi_undefined;
    napi_typeof(env, argv[1], &vt);
    if (vt == napi_number) napi_get_value_int64(env, argv[1], &expectedGenRaw);
  }
  if (argc >= 3) {
    napi_valuetype vt = napi_undefined;
    napi_typeof(env, argv[2], &vt);
    if (vt == napi_boolean) napi_get_value_bool(env, argv[2], &activateWatch);
  }
  if (afterSeqRaw < 0 || expectedGenRaw < 0) {
    return MakeErrorResult(env, "invalid_arguments", "drainTakeoverSignals requires non-negative cursor arguments");
  }
  const uint64_t afterSeq = static_cast<uint64_t>(afterSeqRaw);
  const uint64_t expectedGen = static_cast<uint64_t>(expectedGenRaw);

  std::vector<ResolvedTakeoverSignal> outSignals;
  uint64_t currentGen = 0;
  uint64_t latestSeq = 0;
  uint64_t nextSeq = afterSeq;
  bool overflowed = false;
  bool genMismatch = false;

  {
    std::lock_guard<std::mutex> rlk(gTakeoverResolveMutex);
    uint64_t activeGen = gActiveWatchGen.load(std::memory_order_acquire);
    uint64_t effectiveAfterSeq = afterSeq;
    if (activateWatch && activeGen == 0) {
      // Fresh watch activation: allocate monotonic generation, reset queue for newGen, publish gActiveWatchGen,
      // then IMMEDIATELY drain so any concurrent first signal arriving during activation is NEVER swallowed!
      activeGen = gNextTakeoverGen.fetch_add(1, std::memory_order_acq_rel) + 1;
      ResetTakeoverQueuesLocked(activeGen);
      gActiveWatchGen.store(activeGen, std::memory_order_release);
      effectiveAfterSeq = 0;
      nextSeq = 0;
    }

    currentGen = activeGen;
    if (activeGen == 0) {
      genMismatch = true;
      latestSeq = 0;
    } else {
      DrainRawTakeoverSignalsLocked();
      // Re-verify activeGen did not get torn down concurrently by monitor fault/stop
      const uint64_t stillGen = gActiveWatchGen.load(std::memory_order_acquire);
      if (stillGen != activeGen) {
        currentGen = stillGen;
        genMismatch = true;
        latestSeq = 0;
      } else {
        const uint64_t prod = gProducerState.load(std::memory_order_acquire);
        const uint64_t prodSeq = (UnpackGen(prod) == activeGen) ? UnpackSeq(prod) : 0;
        latestSeq = std::max(gResolvedLatestSeq, prodSeq);
        genMismatch = (expectedGen > 0 && expectedGen != activeGen);
        if (effectiveAfterSeq > latestSeq) {
          genMismatch = true;
        } else {
          const uint64_t rawOvGen = gRawRingOverflowGen.load(std::memory_order_acquire);
          const uint64_t rawOvSeq = gRawRingOverflowSeq.load(std::memory_order_acquire);
          if (rawOvGen == activeGen && rawOvSeq > effectiveAfterSeq) {
            overflowed = true;
          } else if (!gResolvedSignals.empty()) {
            if (gResolvedSignals.front().seq > (effectiveAfterSeq + 1)) {
              overflowed = true;
            }
          } else if (gResolvedLatestSeq > effectiveAfterSeq) {
            overflowed = true;
          }
          if (!overflowed && !genMismatch) {
            for (const auto& s : gResolvedSignals) {
              if (s.monitorGen != activeGen) continue;
              if (s.seq > effectiveAfterSeq) {
                outSignals.push_back(s);
                if (s.seq > nextSeq) nextSeq = s.seq;
              }
            }
          }
        }
      }
    }
  }

  napi_value res = MakeOkResult(env);
  SetPropInt64(env, res, "monitorGen", static_cast<int64_t>(currentGen));
  SetPropInt64(env, res, "nextSeq", static_cast<int64_t>(nextSeq));
  SetPropInt64(env, res, "latestSeq", static_cast<int64_t>(latestSeq));
  SetPropBool(env, res, "overflowed", overflowed);
  SetPropBool(env, res, "monitorGenMismatch", genMismatch);

  napi_value arr;
  napi_create_array_with_length(env, outSignals.size(), &arr);
  for (size_t i = 0; i < outSignals.size(); ++i) {
    const auto& s = outSignals[i];
    napi_value item;
    napi_create_object(env, &item);
    SetPropInt64(env, item, "seq", static_cast<int64_t>(s.seq));
    SetPropInt64(env, item, "monitorGen", static_cast<int64_t>(s.monitorGen));
    SetPropString(env, item, "kind", PreemptKindToString(s.kind));
    SetPropBool(env, item, "eventTimeTargetProven", s.eventTimeTargetProven);
    SetPropBool(env, item, "keyboardFocusStable", s.keyboardFocusStable);
    SetPropString(env, item, "clockSource", "darwin_clock_uptime_raw_ns");
    SetPropString(env, item, "eventTimeNs", std::to_string(s.eventUptimeRawNs));
    if (s.hasPointerHit) {
      napi_value hw;
      napi_create_object(env, &hw);
      SetPropBool(env, hw, "valid", s.hitValid);
      SetPropBool(env, hw, "ambiguous", s.hitAmbiguous);
      SetPropBool(env, hw, "onEmptyDesktop", s.hitOnEmptyDesktop);
      SetPropInt32(env, hw, "pid", s.hitPid);
      SetPropInt64(env, hw, "window_id", s.hitWindowId);
      napi_set_named_property(env, item, "hitWindow", hw);
    } else {
      napi_value nullVal;
      napi_get_null(env, &nullVal);
      napi_set_named_property(env, item, "hitWindow", nullVal);
    }
    napi_value fgw;
    napi_create_object(env, &fgw);
    SetPropBool(env, fgw, "valid", s.fgValid);
    SetPropBool(env, fgw, "ambiguous", s.fgAmbiguous);
    SetPropInt32(env, fgw, "pid", s.fgPid);
    SetPropInt64(env, fgw, "window_id", s.fgWindowId);
    napi_set_named_property(env, item, "fgWindow", fgw);
    napi_set_element(env, arr, static_cast<uint32_t>(i), item);
  }
  napi_set_named_property(env, res, "signals", arr);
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
  AbortAllScopedDirectUi();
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
  AbortAllScopedDirectUi();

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
            if (QuerySecureEventInputEnabled()) {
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
          if (QuerySecureEventInputEnabled()) {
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
          if (secureInputMidType || QuerySecureEventInputEnabled()) {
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

void ApplyAxRemainingTimeoutBounded(AXUIElementRef el, int64_t deadlineMs, float maxSecs) {
  if (!el) return;
  const int64_t remMs = std::max<int64_t>(150, deadlineMs - NowMs());
  const float upper = std::clamp(maxSecs, 0.15f, 4.5f);
  const float secs = std::clamp(static_cast<float>(remMs) / 1000.0f, 0.15f, upper);
  AXUIElementSetMessagingTimeout(el, secs);
}

void ApplyAxRemainingTimeout(AXUIElementRef el, int64_t deadlineMs) {
  ApplyAxRemainingTimeoutBounded(el, deadlineMs, 1.5f);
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

struct AxCheckboxOpArgs {
  bool scopedMode = false;
  std::string operationId;
  std::string targetKey;
  int32_t pid = 0;
  int32_t expectedForegroundPid = 0;
  int64_t windowNumber = 0;
  std::string windowTitle;
  std::string windowIdentifier;
  std::string elementIdentifier;
  std::string elementTitle;
  bool expectedChecked = false;
  bool targetChecked = false;
  int64_t deadlineMs = 0;
  uint64_t enqueueEpoch = 0;
  uint64_t expectedEmergencySeq = 0;
  bool hasBaselineSignalSeq = false;
  uint64_t baselineSignalSeq = 0;
  uint64_t baselineMonitorGen = 0;
  std::shared_ptr<ScopedDirectUiOpState> preRegisteredState;
};

bool CopyAxWindowBounds(AXUIElementRef winEl, CGRect* outRect) {
  if (!winEl || !outRect) return false;
  CFTypeRef posRaw = nullptr;
  CFTypeRef sizeRaw = nullptr;
  if (AXUIElementCopyAttributeValue(winEl, kAXPositionAttribute, &posRaw) != kAXErrorSuccess || !posRaw) {
    return false;
  }
  if (AXUIElementCopyAttributeValue(winEl, kAXSizeAttribute, &sizeRaw) != kAXErrorSuccess || !sizeRaw) {
    CFRelease(posRaw);
    return false;
  }
  CGPoint pt = CGPointZero;
  CGSize sz = CGSizeZero;
  bool ok = (CFGetTypeID(posRaw) == AXValueGetTypeID() &&
             CFGetTypeID(sizeRaw) == AXValueGetTypeID() &&
             AXValueGetValue(static_cast<AXValueRef>(posRaw), static_cast<AXValueType>(kAXValueCGPointType), &pt) &&
             AXValueGetValue(static_cast<AXValueRef>(sizeRaw), static_cast<AXValueType>(kAXValueCGSizeType), &sz));
  CFRelease(posRaw);
  CFRelease(sizeRaw);
  if (!ok) return false;
  *outRect = CGRectMake(pt.x, pt.y, sz.width, sz.height);
  return true;
}

// Resolve CGWindowNumber for a verified AXWindow using 100% public CGWindowListCopyWindowInfo + AX bounds cross-check.
// Returns 0 if ambiguous (multiple matching bounds) or unavailable.
int64_t ResolvePublicCgWindowIdForAxWindowWithOption(int32_t pid, const CGRect& axRect, CGWindowListOption opts) {
  CFArrayRef winList = CGWindowListCopyWindowInfo(opts, kCGNullWindowID);
  if (!winList) return 0;
  int64_t matchedId = 0;
  int matchCount = 0;
  const CFIndex count = CFArrayGetCount(winList);
  for (CFIndex i = 0; i < count; ++i) {
    CFDictionaryRef w = static_cast<CFDictionaryRef>(CFArrayGetValueAtIndex(winList, i));
    if (!w || CFGetTypeID(w) != CFDictionaryGetTypeID()) continue;
    CFNumberRef pidNum = static_cast<CFNumberRef>(CFDictionaryGetValue(w, kCGWindowOwnerPID));
    int32_t wpid = 0;
    if (!pidNum || CFGetTypeID(pidNum) != CFNumberGetTypeID() ||
        !CFNumberGetValue(pidNum, kCFNumberSInt32Type, &wpid) || wpid != pid) {
      continue;
    }
    CFNumberRef layerNum = static_cast<CFNumberRef>(CFDictionaryGetValue(w, kCGWindowLayer));
    int32_t layer = 0;
    if (layerNum && CFGetTypeID(layerNum) == CFNumberGetTypeID()) {
      CFNumberGetValue(layerNum, kCFNumberSInt32Type, &layer);
    }
    if (layer != 0) continue;
    CFDictionaryRef boundsDict = static_cast<CFDictionaryRef>(CFDictionaryGetValue(w, kCGWindowBounds));
    CGRect cgRect = CGRectZero;
    if (!boundsDict || CFGetTypeID(boundsDict) != CFDictionaryGetTypeID() ||
        !CGRectMakeWithDictionaryRepresentation(boundsDict, &cgRect)) {
      continue;
    }
    if (std::fabs(cgRect.origin.x - axRect.origin.x) <= 2.0 &&
        std::fabs(cgRect.origin.y - axRect.origin.y) <= 2.0 &&
        std::fabs(cgRect.size.width - axRect.size.width) <= 2.0 &&
        std::fabs(cgRect.size.height - axRect.size.height) <= 2.0) {
      CFNumberRef widNum = static_cast<CFNumberRef>(CFDictionaryGetValue(w, kCGWindowNumber));
      int64_t wnum = 0;
      if (widNum && CFGetTypeID(widNum) == CFNumberGetTypeID() &&
          CFNumberGetValue(widNum, kCFNumberSInt64Type, &wnum) && wnum > 0) {
        matchedId = wnum;
        matchCount += 1;
      }
    }
  }
  CFRelease(winList);
  return matchCount == 1 ? matchedId : 0;
}

int64_t ResolvePublicCgWindowIdForAxWindow(int32_t pid, AXUIElementRef winEl) {
  CGRect axRect = CGRectZero;
  if (!CopyAxWindowBounds(winEl, &axRect)) return 0;
  const int64_t onScreenId = ResolvePublicCgWindowIdForAxWindowWithOption(
      pid, axRect, kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements);
  if (onScreenId > 0) return onScreenId;
  return ResolvePublicCgWindowIdForAxWindowWithOption(
      pid, axRect, kCGWindowListOptionAll | kCGWindowListExcludeDesktopElements);
}

struct ThreadSafeFocusedWindowInfo {
  bool valid = false;
  int32_t pid = 0;
  ScopedCFRef<AXUIElementRef> focusedWin;
  int64_t windowId = 0;
  bool corroboratedViaNoValueFallback = false;
  std::string diagCode;
};

// Serialize process-global AXUIElementCreateSystemWide() timeout & attribute query across concurrent
// libuv workers (per AXUIElement.h, AXUIElementSetMessagingTimeout on sysWide mutates global timeout).
std::mutex gAxSysWideMutex;

void PopulateAxFocusedWindowBestEffort(
    AXUIElementRef appEl,
    int32_t appPid,
    int64_t deadlineMs,
    ThreadSafeFocusedWindowInfo* out) {
  if (!appEl || appPid <= 0 || !out) return;
  // Never issue Mach AX IPC back to self from worker when main-thread focus tracker already holds ownKeyWindowNumber.
  if (appPid == static_cast<int32_t>(getpid())) {
    const int64_t ownKey = gFocusTracker.ownKeyWindowNumber.load(std::memory_order_acquire);
    if (ownKey > 0) {
      out->windowId = ownKey;
    }
    return;
  }
  ApplyAxRemainingTimeoutBounded(appEl, deadlineMs, 0.35f);
  CFTypeRef rawWin = nullptr;
  if (AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute, &rawWin) == kAXErrorSuccess &&
      rawWin && CFGetTypeID(rawWin) == AXUIElementGetTypeID()) {
    out->focusedWin.reset(static_cast<AXUIElementRef>(rawWin));
    ApplyAxRemainingTimeoutBounded(out->focusedWin.ref, deadlineMs, 0.35f);
    out->windowId = ResolvePublicCgWindowIdForAxWindow(appPid, out->focusedWin.ref);
  } else if (rawWin) {
    CFRelease(rawWin);
  }
}

// Thread-safe foreground/keyboard-focus query using public AXUIElementCreateSystemWide (NO AppKit/NSWorkspace
// on worker threads, NO main-thread dispatch_sync, and NEVER uses top-most CGWindowList as fake keyboard focus!).
// When sysWide kAXFocusedApplicationAttribute returns specifically kAXErrorNoValue (-25212, which macOS can emit
// while an Electron/self process is active), falls back ONLY with strict multi-source live corroboration:
//   1. Main-thread NSWorkspace + NSApp observer must be installed with a valid tracked frontmost PID;
//   2. When checking a specific target (targetAppEl/targetPid), live Mach AX IPC to targetAppEl MUST confirm
//      kAXFrontmostAttribute == false (if true, immediately report targetPid as focused; if unreadable, fail-closed)
//      and targetWindowEl kAXFocusedAttribute != true;
//   3. For trackedPid == selfPid, ownAppActive (from NSWorkspace + [NSApp isActive]) must hold and focusChangeSeq
//      must remain stable across verification (and focusedWin stays null so same-PID self-target fails closed);
//   4. For trackedPid != selfPid, live Mach AX IPC to AXUIElementCreateApplication(trackedPid) MUST confirm
//      kAXFrontmostAttribute == true and focusChangeSeq must remain stable.
// Any other AXError (e.g. kAXErrorAPIDisabled, kAXErrorCannotComplete) strictly fails closed with zero fallback.
ThreadSafeFocusedWindowInfo QueryFocusedWindowThreadSafe(
    int64_t deadlineMs,
    AXUIElementRef targetAppEl = nullptr,
    int32_t targetPid = 0,
    AXUIElementRef targetWindowEl = nullptr) {
  ThreadSafeFocusedWindowInfo info;
  CFTypeRef rawApp = nullptr;
  AXError appErr = kAXErrorFailure;
  {
    std::lock_guard<std::mutex> sysLk(gAxSysWideMutex);
    ScopedCFRef<AXUIElementRef> sysWide(AXUIElementCreateSystemWide());
    if (!sysWide) {
      info.diagCode = "ax_syswide_null";
      return info;
    }
    ApplyAxRemainingTimeout(sysWide.ref, deadlineMs);
    appErr = AXUIElementCopyAttributeValue(sysWide.ref, kAXFocusedApplicationAttribute, &rawApp);
  }
  if (appErr == kAXErrorSuccess) {
    if (!rawApp || CFGetTypeID(rawApp) != AXUIElementGetTypeID()) {
      if (rawApp) CFRelease(rawApp);
      info.diagCode = "ax_focused_app_bad_type";
      return info;
    }
    ScopedCFRef<AXUIElementRef> focusedApp(static_cast<AXUIElementRef>(rawApp));
    pid_t fpid = 0;
    const AXError pidErr = AXUIElementGetPid(focusedApp.ref, &fpid);
    if (pidErr != kAXErrorSuccess) {
      info.diagCode = AxErrorToString(pidErr);
      return info;
    }
    if (fpid <= 0) {
      info.diagCode = "ax_focused_app_pid_invalid";
      return info;
    }
    info.valid = true;
    info.pid = static_cast<int32_t>(fpid);
    info.diagCode = "ax_focused_app_exact";
    const int32_t selfPid = static_cast<int32_t>(getpid());
    // When verifying focus for a specific targetPid and a DIFFERENT PID is frontmost, skip querying that
    // unrelated app's AXFocusedWindow (prevents a busy unrelated foreground app like Chrome from stalling
    // an independent background operation on another app like Device Hub!). Same-PID targets still disambiguate,
    // EXCEPT never invoke in-process AX on selfPid from a background worker thread (HIServices short-circuits
    // into Electron/AppKit on the calling worker thread and crashes V8).
    if (info.pid == selfPid) {
      info.windowId = gFocusTracker.ownKeyWindowNumber.load(std::memory_order_acquire);
    } else if (targetPid <= 0 || info.pid == targetPid) {
      PopulateAxFocusedWindowBestEffort(focusedApp.ref, info.pid, deadlineMs, &info);
    }
    return info;
  }

  if (rawApp) CFRelease(rawApp);
  // Strictly fail closed on any AXError other than kAXErrorNoValue (e.g. kAXErrorAPIDisabled / kAXErrorCannotComplete).
  if (appErr != kAXErrorNoValue) {
    info.diagCode = AxErrorToString(appErr);
    return info;
  }

  // Tier 2 (strictly kAXErrorNoValue only): corroborated main-thread observer + live target/external AX verification.
  if (!gFocusTracker.installed.load(std::memory_order_acquire)) {
    info.diagCode = "ax_novalue_tracker_uninstalled";
    return info;
  }
  const uint64_t seqBefore = gFocusTracker.focusChangeSeq.load(std::memory_order_acquire);
  const bool trackedValid = gFocusTracker.frontmostValid.load(std::memory_order_acquire);
  const int32_t trackedPid = gFocusTracker.frontmostPid.load(std::memory_order_acquire);
  const bool ownActive = gFocusTracker.ownAppActive.load(std::memory_order_acquire);
  const int64_t ownKeyWinNum = gFocusTracker.ownKeyWindowNumber.load(std::memory_order_acquire);
  if (!trackedValid || trackedPid <= 0) {
    info.diagCode = "ax_novalue_tracker_empty";
    return info;
  }

  const int32_t selfPid = static_cast<int32_t>(getpid());
  // Live check on target process/window first: catches target activation even if NSWorkspace notification lags!
  // Never call AX on selfPid from a background worker thread (in-process HIServices short-circuit crashes Electron V8).
  if (targetAppEl != nullptr && targetPid > 0 && targetPid != selfPid) {
    ApplyAxRemainingTimeout(targetAppEl, deadlineMs);
    bool targetFrontmost = false;
    if (!CopyAxBoolAttr(targetAppEl, kAXFrontmostAttribute, &targetFrontmost)) {
      info.diagCode = "ax_novalue_target_frontmost_unreadable";
      return info;
    }
    if (targetFrontmost) {
      info.valid = true;
      info.pid = targetPid;
      info.corroboratedViaNoValueFallback = true;
      info.diagCode = "ax_novalue_target_frontmost";
      PopulateAxFocusedWindowBestEffort(targetAppEl, targetPid, deadlineMs, &info);
      return info;
    }
    if (targetWindowEl != nullptr) {
      ApplyAxRemainingTimeout(targetWindowEl, deadlineMs);
      bool targetWinFocused = false;
      if (CopyAxBoolAttr(targetWindowEl, kAXFocusedAttribute, &targetWinFocused) && targetWinFocused) {
        info.valid = true;
        info.pid = targetPid;
        info.corroboratedViaNoValueFallback = true;
        info.diagCode = "ax_novalue_target_win_focused";
        CFRetain(targetWindowEl);
        info.focusedWin.reset(targetWindowEl);
        info.windowId = ResolvePublicCgWindowIdForAxWindow(targetPid, targetWindowEl);
        return info;
      }
    }
  }

  if (trackedPid == selfPid) {
    if (!ownActive) {
      info.diagCode = "ax_novalue_own_not_active";
      return info;
    }
    if (gFocusTracker.focusChangeSeq.load(std::memory_order_acquire) != seqBefore ||
        !gFocusTracker.ownAppActive.load(std::memory_order_acquire) ||
        gFocusTracker.frontmostPid.load(std::memory_order_acquire) != selfPid) {
      info.diagCode = "ax_novalue_focus_raced";
      return info;
    }
    // Note: focusedWin intentionally stays null here so same-PID targeting of selfPid fails closed in RunAxCheckboxWorkerCore.
    info.valid = true;
    info.pid = selfPid;
    info.windowId = ownKeyWinNum;
    info.corroboratedViaNoValueFallback = true;
    return info;
  }

  // External tracked frontmost PID != selfPid: NEVER trust observer alone; corroborate LIVE via AXFrontmost!
  ScopedCFRef<AXUIElementRef> extApp(AXUIElementCreateApplication(static_cast<pid_t>(trackedPid)));
  if (!extApp) {
    info.diagCode = "ax_novalue_ext_frontmost_unconfirmed";
    return info;
  }
  ApplyAxRemainingTimeout(extApp.ref, deadlineMs);
  bool extFrontmost = false;
  if (!CopyAxBoolAttr(extApp.ref, kAXFrontmostAttribute, &extFrontmost) || !extFrontmost) {
    info.diagCode = "ax_novalue_ext_frontmost_unconfirmed";
    return info;
  }
  PopulateAxFocusedWindowBestEffort(extApp.ref, trackedPid, deadlineMs, &info);
  if (gFocusTracker.focusChangeSeq.load(std::memory_order_acquire) != seqBefore ||
      gFocusTracker.frontmostPid.load(std::memory_order_acquire) != trackedPid) {
    info.focusedWin.reset();
    info.windowId = 0;
    info.diagCode = "ax_novalue_focus_raced";
    return info;
  }
  info.valid = true;
  info.pid = trackedPid;
  info.corroboratedViaNoValueFallback = true;
  return info;
}

FocusedWindowIdResult QueryFocusedWindowIdsThreadSafe(int64_t deadlineMs) {
  ThreadSafeFocusedWindowInfo f = QueryFocusedWindowThreadSafe(deadlineMs);
  FocusedWindowIdResult out;
  out.valid = f.valid;
  out.pid = f.pid;
  out.windowId = f.windowId;
  out.diagCode = std::move(f.diagCode);
  return out;
}

bool DoesSignalWindowCollideTarget(int32_t targetPid, int64_t targetWinId, int32_t obsPid, int64_t obsWinId) {
  if (obsPid <= 0) return true;  // fail-closed
  if (obsPid != targetPid) return false;
  if (targetWinId > 0 && obsWinId > 0 && targetWinId != obsWinId) return false;
  return true;  // same window or same-PID un-disambiguated -> conservative collision
}

struct ScopedSignalCheckOutcome {
  bool ok = false;
  std::string errorCode;
  std::string error;
  std::string diagStage;
  std::string diagAxError;
  uint64_t checkedSeq = 0;
  uint64_t checkedOverflowGen = 0;
  uint64_t checkedOverflowSeq = 0;
};

// Drains any pending raw critical takeover signals and verifies ALL signals > baselineSignalSeq
// against this scoped op's resolved target window (closes the pre-dispatch gap before JS receives TSFN!).
ScopedSignalCheckOutcome CheckUnconsumedTakeoverSignalsForScopedOp(
    int32_t targetPid,
    int64_t targetWinId,
    uint64_t baselineSignalSeq,
    uint64_t baselineMonitorGen,
    bool strictForegroundOnPointerHit = true) {
  ScopedSignalCheckOutcome out;
  std::lock_guard<std::mutex> rlk(gTakeoverResolveMutex);
  DrainRawTakeoverSignalsLocked();
  const uint64_t activeGen = gActiveWatchGen.load(std::memory_order_acquire);
  if (baselineMonitorGen == 0 || activeGen != baselineMonitorGen || gResolvedActiveGen != baselineMonitorGen) {
    out.errorCode = "takeover_signal_evidence_inconsistent";
    out.error = "macOS takeover watch generation changed or became inactive before scoped AX dispatch.";
    return out;
  }
  const uint64_t rawOvGen = gRawRingOverflowGen.load(std::memory_order_acquire);
  const uint64_t rawOvSeq = gRawRingOverflowSeq.load(std::memory_order_acquire);
  const uint64_t prod = gProducerState.load(std::memory_order_acquire);
  const uint64_t prodSeq = (UnpackGen(prod) == activeGen) ? UnpackSeq(prod) : 0;
  const uint64_t latestSeq = std::max(gResolvedLatestSeq, prodSeq);
  if (baselineSignalSeq > latestSeq) {
    out.errorCode = "takeover_signal_evidence_inconsistent";
    out.error = "macOS takeover signal cursor exceeded native sequence before scoped AX dispatch.";
    return out;
  }
  if ((rawOvGen == activeGen && rawOvSeq > baselineSignalSeq) ||
      (!gResolvedSignals.empty() && gResolvedSignals.front().seq > (baselineSignalSeq + 1)) ||
      (gResolvedSignals.empty() && gResolvedLatestSeq > baselineSignalSeq)) {
    out.errorCode = "takeover_signal_overflow";
    out.error = "macOS takeover signal queue overflowed before scoped AX dispatch; aborting conservatively.";
    return out;
  }
  uint64_t expectedNext = baselineSignalSeq + 1;
  uint64_t maxChecked = baselineSignalSeq;
  for (const auto& s : gResolvedSignals) {
    if (s.monitorGen != baselineMonitorGen) {
      out.errorCode = "takeover_signal_evidence_inconsistent";
      out.error = "macOS takeover signal generation mismatch before scoped AX dispatch.";
      return out;
    }
    if (s.seq <= baselineSignalSeq) continue;
    if (s.seq != expectedNext) {
      out.errorCode = "takeover_signal_evidence_inconsistent";
      out.error = "macOS takeover signal sequence gap before scoped AX dispatch.";
      return out;
    }
    expectedNext += 1;
    maxChecked = s.seq;
    if (s.kind == 4 || s.kind == 5) {
      if (!strictForegroundOnPointerHit && s.keyboardFocusStable && s.fgValid && !s.fgAmbiguous && s.fgPid > 0) {
        if (DoesSignalWindowCollideTarget(targetPid, targetWinId, s.fgPid, s.fgWindowId)) {
          out.errorCode = "human_window_priority";
          out.error = "Physical keyboard/modifier input targeted this bound window prior to dispatch.";
          out.diagStage = "native_signal_keyboard_fg";
          out.diagAxError = (targetWinId > 0 && s.fgWindowId > 0) ? "same_window" : "ambiguous_same_pid";
          return out;
        }
        continue;
      }
      out.errorCode = "human_keyboard_conservative_pause";
      out.error = "macOS HID keyboard/modifier input has no reliable event-time target window; conservatively paused before AX dispatch.";
      return out;
    }
    if (!s.eventTimeTargetProven) {
      out.errorCode = "pointer_target_window_unknown";
      out.error = "Unconsumed physical input lacked proven event-time target window prior to macOS AX dispatch.";
      return out;
    }
    if (s.hasPointerHit) {
      if (!strictForegroundOnPointerHit && s.hitValid && !s.hitAmbiguous && s.hitOnEmptyDesktop) {
        continue;
      }
      if (!s.hitValid || s.hitAmbiguous || s.hitPid <= 0) {
        out.errorCode = "pointer_target_window_unknown";
        out.error = "Unconsumed physical pointer signal had unknown/ambiguous target window prior to macOS AX dispatch.";
        return out;
      }
      if (DoesSignalWindowCollideTarget(targetPid, targetWinId, s.hitPid, s.hitWindowId)) {
        out.errorCode = "human_window_priority";
        out.error = "Unconsumed physical click/scroll hit this window prior to macOS AX dispatch.";
        out.diagStage = "native_signal_pointer_hit";
        out.diagAxError = (targetWinId > 0 && s.hitWindowId > 0) ? "same_window" : "ambiguous_same_pid";
        return out;
      }
      if (!strictForegroundOnPointerHit) {
        continue;
      }
    }
    if (!s.fgValid || s.fgAmbiguous || s.fgPid <= 0) {
      out.errorCode = "foreground_window_unavailable";
      out.error = "Foreground window identity was unavailable during pending takeover signal.";
      out.diagStage = "native_signal_fg";
      out.diagAxError = s.fgDiagCode;
      return out;
    }
    if (DoesSignalWindowCollideTarget(targetPid, targetWinId, s.fgPid, s.fgWindowId)) {
      out.errorCode = "human_window_priority";
      out.error = "Unconsumed physical input targeted this window (foreground) prior to macOS AX dispatch.";
      out.diagStage = "native_signal_pointer_fg";
      out.diagAxError = (targetWinId > 0 && s.fgWindowId > 0) ? "same_window" : "ambiguous_same_pid";
      return out;
    }
  }
  out.ok = true;
  out.checkedSeq = maxChecked;
  out.checkedOverflowGen = rawOvGen;
  out.checkedOverflowSeq = rawOvSeq;
  return out;
}

WorkerResult RunAxCheckboxWorkerCore(const AxCheckboxOpArgs& op, uint64_t expectedCancelSeq) {
  const uint64_t workerEnterNs = NowUptimeRawNs();
  const bool scopedMode = op.scopedMode;
  const int32_t pid = op.pid;
  const int32_t expectedForegroundPid = op.expectedForegroundPid;
  const std::string& windowTitle = op.windowTitle;
  const std::string& windowIdentifier = op.windowIdentifier;
  const std::string& elementIdentifier = op.elementIdentifier;
  const std::string& elementTitle = op.elementTitle;
  const bool expectedChecked = op.expectedChecked;
  const bool targetChecked = op.targetChecked;
  const int64_t deadlineMs = op.deadlineMs;
  const uint64_t enqueueEpoch = op.enqueueEpoch;
  const uint64_t expectedEmergencySeq = op.expectedEmergencySeq;

  // 0. Reject self-PID AX on background worker (HIServices short-circuits in-process AX onto calling thread -> Electron V8 SIGSEGV)
  if (pid == static_cast<int32_t>(getpid())) {
    return MakeCheckboxPreDispatchError(
        "self_process_ax_unsupported",
        "In-process macOS AX Direct-UI on FlopsDesktop's own PID is disabled for thread safety.",
        expectedChecked,
        targetChecked);
  }
  // 0b. Check cancel/epoch/deadline BEFORE touching any OS API or lock
  if (scopedMode) {
    if (gGlobalEmergencySeq.load(std::memory_order_acquire) != expectedEmergencySeq) {
      return MakeCheckboxPreDispatchError(
          "cancelled",
          "Scoped Direct-UI operation was cancelled by global stop prior to execution.",
          expectedChecked,
          targetChecked);
    }
  } else if (gCancelSeq.load(std::memory_order_acquire) != expectedCancelSeq) {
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

  // Exclusive mode keeps single-flight gCheckboxInFlight; scoped mode allows concurrent distinct targets!
  bool acquiredExclusive = false;
  if (!scopedMode) {
    bool expectedIdle = false;
    if (!gCheckboxInFlight.compare_exchange_strong(expectedIdle, true, std::memory_order_seq_cst)) {
      return MakeCheckboxPreDispatchError(
          "control_busy",
          "Another direct UI checkbox operation is still in progress.",
          expectedChecked,
          targetChecked);
    }
    acquiredExclusive = true;
  } else if (gCheckboxInFlight.load(std::memory_order_acquire)) {
    return MakeCheckboxPreDispatchError(
        "control_busy",
        "Exclusive direct UI checkbox operation is in progress.",
        expectedChecked,
        targetChecked);
  }
  struct CheckboxInFlightGuard {
    bool active = false;
    ~CheckboxInFlightGuard() {
      if (active) gCheckboxInFlight.store(false, std::memory_order_release);
    }
  } inFlightGuard{acquiredExclusive};

  // Non-blocking check against active OS mouse/keyboard injection (immediately releases gInjectMutex)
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

  if (!scopedMode) {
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
  } else {
    // Scoped multi-session preflight: monitor health + permissions + session/secure input (no unrelated cooldown abort!)
    if (gFaultListenerLost.load(std::memory_order_acquire) || !IsMonitorHealthyNow()) {
      return MakeCheckboxPreDispatchError(
          "input_listener_unavailable",
          "macOS physical input monitor is unavailable before scoped Direct-UI.",
          expectedChecked,
          targetChecked);
    }
    if (!AXIsProcessTrusted()) {
      return MakeCheckboxPreDispatchError(
          "accessibility_denied",
          "macOS Accessibility permission is not granted.",
          expectedChecked,
          targetChecked);
    }
    const SessionState sess = QuerySessionState();
    if (!sess.onConsole || sess.screenLocked) {
      return MakeCheckboxPreDispatchError(
          "session_locked",
          "macOS GUI session is locked.",
          expectedChecked,
          targetChecked);
    }
    if (QuerySecureEventInputEnabled()) {
      return MakeCheckboxPreDispatchError(
          "secure_input_active",
          "macOS Secure Event Input is active.",
          expectedChecked,
          targetChecked);
    }
  }

  std::shared_ptr<std::atomic<int>> phase;
  std::shared_ptr<ScopedDirectUiOpState> scopedState;
  if (!scopedMode) {
    phase = std::make_shared<std::atomic<int>>(static_cast<int>(DirectDispatchPhase::PreDispatch));
    std::lock_guard<std::mutex> plk(gCheckboxPhaseMutex);
    if (gCancelSeq.load(std::memory_order_acquire) != expectedCancelSeq) {
      return MakeCheckboxPreDispatchError(
          "cancelled",
          "Direct checkbox operation was cancelled before registering phase.",
          expectedChecked,
          targetChecked);
    }
    gActiveCheckboxPhase = phase;
  } else {
    scopedState = op.preRegisteredState;
    if (!scopedState) {
      return MakeCheckboxPreDispatchError(
          "cancelled",
          "Scoped Direct-UI operation lacked pre-registered state.",
          expectedChecked,
          targetChecked);
    }
    std::lock_guard<std::mutex> slk(gScopedDirectUiMutex);
    if (gGlobalEmergencySeq.load(std::memory_order_acquire) != expectedEmergencySeq ||
        gCancelledScopedOpIds.count(op.operationId) > 0 ||
        scopedState->cancelRequested.load(std::memory_order_acquire) ||
        scopedState->phase.load(std::memory_order_acquire) == static_cast<int>(DirectDispatchPhase::AbortedBeforeDispatch)) {
      return MakeCheckboxPreDispatchError(
          "cancelled",
          "Scoped Direct-UI operation was cancelled before worker execution.",
          expectedChecked,
          targetChecked);
    }
    gScopedActiveOpsCount.fetch_add(1, std::memory_order_acq_rel);
  }
  struct ActivePhaseGuard {
    bool scoped = false;
    std::string opId;
    std::string targetKey;
    std::shared_ptr<std::atomic<int>> mineExclusive;
    std::shared_ptr<ScopedDirectUiOpState> mineScoped;
    ~ActivePhaseGuard() {
      if (!scoped) {
        std::lock_guard<std::mutex> plk(gCheckboxPhaseMutex);
        if (gActiveCheckboxPhase == mineExclusive) {
          gActiveCheckboxPhase.reset();
        }
      } else {
        gScopedActiveOpsCount.fetch_sub(1, std::memory_order_acq_rel);
        std::lock_guard<std::mutex> slk(gScopedDirectUiMutex);
        auto it = gScopedDirectUiStates.find(opId);
        if (it != gScopedDirectUiStates.end() && it->second == mineScoped) {
          gScopedDirectUiStates.erase(it);
        }
        gScopedActiveTargetKeys.erase(targetKey);
        for (auto wit = gScopedActiveRealWindows.begin(); wit != gScopedActiveRealWindows.end();) {
          if (wit->opId == opId) {
            if (wit->axWin) CFRelease(wit->axWin);
            wit = gScopedActiveRealWindows.erase(wit);
          } else {
            ++wit;
          }
        }
      }
    }
  } phaseGuard{scopedMode, op.operationId, op.targetKey, phase, scopedState};

  auto isAbortedBeforeDispatch = [&]() -> bool {
    if (!scopedMode) {
      return phase->load(std::memory_order_acquire) == static_cast<int>(DirectDispatchPhase::AbortedBeforeDispatch);
    }
    return scopedState->cancelRequested.load(std::memory_order_acquire) ||
           scopedState->phase.load(std::memory_order_acquire) == static_cast<int>(DirectDispatchPhase::AbortedBeforeDispatch);
  };

  auto checkPreDispatchAbort = [&](WorkerResult* outAbort) -> bool {
    if (gFaultListenerLost.load(std::memory_order_acquire) || !IsMonitorHealthyNow()) {
      *outAbort = MakeCheckboxPreDispatchError(
          "input_listener_unavailable",
          "macOS physical input monitor faulted before checkbox dispatch.",
          expectedChecked,
          targetChecked);
      return true;
    }
    if (isAbortedBeforeDispatch()) {
      *outAbort = MakeCheckboxPreDispatchError(
          "cancelled",
          "Direct checkbox operation was cancelled before dispatch.",
          expectedChecked,
          targetChecked);
      return true;
    }
    if (scopedMode) {
      if (gGlobalEmergencySeq.load(std::memory_order_acquire) != expectedEmergencySeq) {
        *outAbort = MakeCheckboxPreDispatchError(
            "cancelled",
            "Scoped Direct-UI operation was cancelled by global stop before dispatch.",
            expectedChecked,
            targetChecked);
        return true;
      }
    } else {
      if (gCancelSeq.load(std::memory_order_acquire) != expectedCancelSeq) {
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
    if (QuerySecureEventInputEnabled()) {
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

        // Secondary native mutual exclusion on the RESOLVED real AXWindow / CGWindowID (prevents alias bypass & covers draining!)
        int64_t resolvedMatchedWindowId = 0;
        if (scopedMode) {
          resolvedMatchedWindowId = ResolvePublicCgWindowIdForAxWindow(pid, matchedWindow.ref);
          if (op.windowNumber > 0) {
            if (resolvedMatchedWindowId <= 0 || resolvedMatchedWindowId != op.windowNumber) {
              return MakeCheckboxPreDispatchError(
                  "window_not_found",
                  "Resolved AXWindow could not be anchored to the pinned CGWindowID (windowNumber mismatch or unavailable).",
                  expectedChecked,
                  targetChecked);
            }
          }
          std::lock_guard<std::mutex> slk(gScopedDirectUiMutex);
          for (const auto& existing : gScopedActiveRealWindows) {
            const bool sameAx = existing.axWin && CFEqual(existing.axWin, matchedWindow.ref);
            const bool sameCgId = resolvedMatchedWindowId > 0 && existing.windowId > 0 && existing.windowId == resolvedMatchedWindowId;
            if (sameAx || sameCgId) {
              return MakeCheckboxPreDispatchError(
                  "target_window_conflict",
                  "Resolved macOS AXWindow is already held by another active or draining scoped Direct-UI operation (alias rejected).",
                  expectedChecked,
                  targetChecked);
            }
          }
          CFRetain(matchedWindow.ref);
          gScopedActiveRealWindows.push_back(ActiveRealAxWindowEntry{op.operationId, matchedWindow.ref, resolvedMatchedWindowId});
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

        // 4. Final pre-dispatch gate re-check + unconsumed takeover signal check + thread-safe AX focus re-verification + atomic CAS arbitration
        bool canDispatch = false;
        if (!scopedMode) {
          WorkerResult abortRes;
          if (checkPreDispatchAbort(&abortRes)) {
            fillMatchedMeta(abortRes);
            return abortRes;
          }
          const ThreadSafeFocusedWindowInfo fgNow =
              QueryFocusedWindowThreadSafe(deadlineMs, appEl.ref, pid, matchedWindow.ref);
          if (!fgNow.valid || fgNow.pid <= 0) {
            WorkerResult fgErr = MakeCheckboxPreDispatchError(
                "foreground_window_unavailable",
                "Unable to re-verify focused application/window via thread-safe AX immediately before dispatch.",
                expectedChecked,
                targetChecked);
            fgErr.cbDiagnosticStage = "native_exclusive_focused_app";
            fgErr.cbDiagnosticAxError = fgNow.diagCode;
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
        } else {
          // Scoped mode: bounded retry loop closes the gap between hook/tap arrival and JS async cancel delivery!
          uint64_t nextBaselineSeq = op.baselineSignalSeq;
          for (int attempt = 0; attempt < 3; ++attempt) {
            WorkerResult abortRes;
            if (checkPreDispatchAbort(&abortRes)) {
              fillMatchedMeta(abortRes);
              return abortRes;
            }
            const ScopedSignalCheckOutcome sigCheck = CheckUnconsumedTakeoverSignalsForScopedOp(
                pid, resolvedMatchedWindowId, nextBaselineSeq, op.baselineMonitorGen);
            if (!sigCheck.ok) {
              WorkerResult sigErr = MakeCheckboxPreDispatchError(
                  sigCheck.errorCode,
                  sigCheck.error,
                  expectedChecked,
                  targetChecked);
              sigErr.cbDiagnosticStage = sigCheck.diagStage;
              sigErr.cbDiagnosticAxError = sigCheck.diagAxError;
              fillMatchedMeta(sigErr);
              return sigErr;
            }
            const ThreadSafeFocusedWindowInfo fgNow =
                QueryFocusedWindowThreadSafe(deadlineMs, appEl.ref, pid, matchedWindow.ref);
            if (!fgNow.valid || fgNow.pid <= 0) {
              WorkerResult fgErr = MakeCheckboxPreDispatchError(
                  "foreground_window_unavailable",
                  "Unable to re-verify focused application/window via thread-safe AX immediately before dispatch.",
                  expectedChecked,
                  targetChecked);
              fgErr.cbDiagnosticStage = "native_worker_focused_app";
              fgErr.cbDiagnosticAxError = fgNow.diagCode;
              fillMatchedMeta(fgErr);
              return fgErr;
            }
            if (fgNow.pid == pid) {
              // Same PID: allow ONLY if focused AXWindow was cleanly obtained AND provably distinct from matchedWindow!
              const bool focusedWinKnown = Boolean(fgNow.focusedWin.ref != nullptr);
              const bool sameAxWindow = focusedWinKnown && CFEqual(fgNow.focusedWin.ref, matchedWindow.ref);
              const bool sameWindowId = (resolvedMatchedWindowId > 0 && fgNow.windowId > 0 && fgNow.windowId == resolvedMatchedWindowId);
              const bool provablyDistinctSamePid =
                  focusedWinKnown && !sameAxWindow &&
                  (resolvedMatchedWindowId <= 0 || (fgNow.windowId > 0 && fgNow.windowId != resolvedMatchedWindowId));
              if (sameAxWindow || sameWindowId || !provablyDistinctSamePid) {
                WorkerResult fgErr = MakeCheckboxPreDispatchError(
                    "human_window_priority",
                    "Target window is focused by the user (or same-PID window focus could not be disambiguated); human priority enforced.",
                    expectedChecked,
                    targetChecked);
                fillMatchedMeta(fgErr);
                return fgErr;
              }
            }
            bool retryForNewSignal = false;
            {
              std::lock_guard<std::mutex> slk(gScopedDirectUiMutex);
              if (gGlobalEmergencySeq.load(std::memory_order_acquire) == expectedEmergencySeq &&
                  !scopedState->cancelRequested.load(std::memory_order_acquire) &&
                  !gFaultListenerLost.load(std::memory_order_acquire) &&
                  IsMonitorHealthyNow() &&
                  NowMs() < deadlineMs &&
                  gActiveWatchGen.load(std::memory_order_acquire) == op.baselineMonitorGen) {
                const uint64_t prod = gProducerState.load(std::memory_order_acquire);
                const uint64_t prodSeq = (UnpackGen(prod) == op.baselineMonitorGen) ? UnpackSeq(prod) : 0;
                const bool hasUnresolvedRaw =
                    gRawRingTail.load(std::memory_order_acquire) != gRawRingHead.load(std::memory_order_acquire);
                const bool ovChanged =
                    (gRawRingOverflowGen.load(std::memory_order_acquire) == op.baselineMonitorGen) &&
                    (gRawRingOverflowSeq.load(std::memory_order_acquire) != sigCheck.checkedOverflowSeq);
                if (hasUnresolvedRaw || prodSeq != sigCheck.checkedSeq || ovChanged) {
                  retryForNewSignal = true;
                } else {
                  int expectedPhase = static_cast<int>(DirectDispatchPhase::PreDispatch);
                  canDispatch = scopedState->phase.compare_exchange_strong(
                      expectedPhase, static_cast<int>(DirectDispatchPhase::Dispatched), std::memory_order_acq_rel);
                }
              }
            }
            if (canDispatch || !retryForNewSignal) break;
            nextBaselineSeq = sigCheck.checkedSeq;
          }
          if (!canDispatch) {
            WorkerResult abortRes;
            if (checkPreDispatchAbort(&abortRes)) {
              fillMatchedMeta(abortRes);
              return abortRes;
            }
            WorkerResult raceErr = MakeCheckboxPreDispatchError(
                "human_window_priority",
                "Continuous physical takeover input raced with pre-dispatch verification; conservatively aborted.",
                expectedChecked,
                targetChecked);
            fillMatchedMeta(raceErr);
            return raceErr;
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

        // 5. Direct native pointer observation pre-window snapshot (coordinates stay strictly stack-local, never logged/output).
        // Anchor obsPreEpoch to enqueueEpoch (verified == gControlEpoch inside the atomic CAS lock above).
        // Limitation: CGEventTap callbacks are delivered asynchronously by WindowServer; we intentionally do NOT add
        // synchronous waits, dummy event fences, or sleeps before obsPost sampling, so trailing events arriving after
        // obsPost are outside this window and zero observed events alone never relaxes full acceptance checks.
        const bool obsPreAxTrusted = AXIsProcessTrusted();
        const bool obsPreFault = gFaultListenerLost.load(std::memory_order_acquire);
        const bool obsPreHealthy = IsMonitorHealthyNow();
        const uint64_t obsPreMonSeq = gMonitorLifecycleSeq.load(std::memory_order_acquire);
        const uint64_t obsPreExt = gExternalMouseEventCount.load(std::memory_order_acquire);
        const uint64_t obsPreOwn = gMouseOwnEchoCount.load(std::memory_order_acquire);
        const uint64_t obsPreEpoch = enqueueEpoch;
        const uint64_t effectiveObsPreEpoch = scopedMode ? gControlEpoch.load(std::memory_order_acquire) : obsPreEpoch;
        double obsPreX = 0.0;
        double obsPreY = 0.0;
        const bool obsPreCursorOk = TrySampleCursorLocationDirect(&obsPreX, &obsPreY);

        // Single AXPress dispatch (NEVER retried, NEVER CGEvent fallback)
        ApplyAxRemainingTimeout(matchedCheckbox.ref, deadlineMs);
        const uint64_t axDispatchStartNs = NowUptimeRawNs();
        const AXError actErr = AXUIElementPerformAction(matchedCheckbox.ref, kAXPressAction);

        // 6. Bounded post-dispatch readback (even when actErr != kAXErrorSuccess, because the action may have taken effect!)
        const int64_t readbackEndMs = std::min<int64_t>(deadlineMs, NowMs() + 250);
        bool readOk = false;
        bool readChecked = false;
        bool readUnsupported = false;
        while (true) {
          if (scopedMode && (scopedState->cancelRequested.load(std::memory_order_acquire) ||
                             gGlobalEmergencySeq.load(std::memory_order_acquire) != expectedEmergencySeq)) {
            break;
          }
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

        // Direct native pointer observation post-window snapshot (immediately after dispatch + readback; no sync fence/sleep)
        const bool obsPostAxTrusted = AXIsProcessTrusted();
        const bool obsPostFault = gFaultListenerLost.load(std::memory_order_acquire);
        const bool obsPostHealthy = IsMonitorHealthyNow();
        const uint64_t obsPostMonSeq = gMonitorLifecycleSeq.load(std::memory_order_acquire);
        const uint64_t obsPostExt = gExternalMouseEventCount.load(std::memory_order_acquire);
        const uint64_t obsPostOwn = gMouseOwnEchoCount.load(std::memory_order_acquire);
        const uint64_t obsPostEpoch = gControlEpoch.load(std::memory_order_acquire);
        double obsPostX = 0.0;
        double obsPostY = 0.0;
        const bool obsPostCursorOk = TrySampleCursorLocationDirect(&obsPostX, &obsPostY);
        // Observation-only cancellation check: strictly scoped to this run's expectedCancelSeq.
        // Every explicit cancel source (CancelActive, EmergencyRelease, module cleanup) increments gCancelSeq.
        // Do NOT read global gCancelRequested here (historical user preemption after cooldown leaves it true,
        // and we must never clear global gCancelRequested or alter dispatch/emergency-release/preemption rules).
        // Listener faults are handled via obsPreFault/obsPostFault/obsPreHealthy/obsPostHealthy, and in-window
        // user movement is reported directly via observedExternalMouseEvents / controlEpochDelta / netCursorDisplacement.
        const bool obsCancelled = (!scopedMode && gCancelSeq.load(std::memory_order_acquire) != expectedCancelSeq) || (scopedMode && (gGlobalEmergencySeq.load(std::memory_order_acquire) != expectedEmergencySeq || scopedState->cancelRequested.load(std::memory_order_acquire)));
        const bool obsTimedOut = (!readOk && NowMs() >= deadlineMs);

        WorkerResult r;
        r.hasCheckboxFields = true;
        r.cbDispatched = true;
        r.hasWorkerTiming = true;
        r.workerEnterNs = workerEnterNs;
        r.workerDispatchStartNs = axDispatchStartNs;
        r.workerExitNs = NowUptimeRawNs();
        r.cbAlreadyInTargetState = false;
        r.cbExpectedChecked = expectedChecked;
        r.cbTargetChecked = targetChecked;
        // Never promise zero side effects after dispatching an action
        r.cbSideEffectPossible = true;
        r.cbRetrySafe = false;
        fillMatchedMeta(r);

        // Finalize strict 8-key pointerObservation
        {
          std::vector<std::string> reasons;
          if (!obsPreAxTrusted || !obsPostAxTrusted) PushUniqueReason(&reasons, "permission_missing");
          if (obsPreFault || obsPostFault) PushUniqueReason(&reasons, "listener_faulted");
          if (!obsPreHealthy || !obsPostHealthy) PushUniqueReason(&reasons, "listener_unhealthy");
          if (obsPreMonSeq != obsPostMonSeq) PushUniqueReason(&reasons, "listener_interrupted_or_recovered");
          if (obsCancelled) PushUniqueReason(&reasons, "cancelled");
          if (obsTimedOut) PushUniqueReason(&reasons, "timeout");
          if (!obsPreCursorOk) PushUniqueReason(&reasons, "pre_sample_unavailable");
          if (!obsPostCursorOk) PushUniqueReason(&reasons, "post_sample_unavailable");
          if (obsPostExt < obsPreExt || obsPostOwn < obsPreOwn || obsPostEpoch < effectiveObsPreEpoch) {
            PushUniqueReason(&reasons, "window_incomplete");
          }
          const double netDisp = (obsPreCursorOk && obsPostCursorOk) ? std::hypot(obsPostX - obsPreX, obsPostY - obsPreY) : -1.0;
          if (obsPreCursorOk && obsPostCursorOk && (!std::isfinite(netDisp) || netDisp < 0.0)) {
            PushUniqueReason(&reasons, "malformed_observation");
          }
          if (reasons.empty()) {
            r.hasPointerObservation = true;
            r.ptrObservationValid = true;
            r.ptrWindowComplete = true;
            r.ptrInvalidReasons.clear();
            r.ptrExternalMouseEvents = obsPostExt - obsPreExt;
            r.ptrOwnMouseEchoEvents = obsPostOwn - obsPreOwn;
            r.ptrControlEpochDelta = obsPostEpoch - effectiveObsPreEpoch;
            r.ptrNetCursorDisplacement = netDisp;
          } else {
            SetInvalidPointerObservation(&r, reasons);
          }
        }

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

  AxCheckboxOpArgs op;
  op.scopedMode = false;
  op.pid = pid;
  op.expectedForegroundPid = expectedForegroundPid;
  if (!ReadJsOptionalStringProp(env, argv[0], "windowTitle", &op.windowTitle) ||
      !ReadJsOptionalStringProp(env, argv[0], "windowIdentifier", &op.windowIdentifier) ||
      !ReadJsOptionalStringProp(env, argv[0], "elementIdentifier", &op.elementIdentifier) ||
      !ReadJsOptionalStringProp(env, argv[0], "elementTitle", &op.elementTitle) ||
      !ReadJsRequiredBoolProp(env, argv[0], "expectedChecked", &op.expectedChecked) ||
      !ReadJsRequiredBoolProp(env, argv[0], "targetChecked", &op.targetChecked)) {
    return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "Invalid setCheckboxState target or boolean fields"));
  }
  if (op.windowTitle.empty() && op.windowIdentifier.empty()) {
    return ResolvedPromise(
        env,
        MakeCheckboxSyncPreError(env, "missing_target_identity", "macOS AX setCheckboxState requires windowTitle or windowIdentifier"));
  }
  if (op.elementIdentifier.empty() && op.elementTitle.empty()) {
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
  op.deadlineMs = NowMs() + timeoutMs;
  op.enqueueEpoch = gControlEpoch.load(std::memory_order_acquire);
  op.expectedEmergencySeq = gGlobalEmergencySeq.load(std::memory_order_acquire);
  InstallMainThreadFocusObserverIfNeeded();
  RefreshMainThreadFocusSnapshot(false, 0);

  return ScheduleAsyncWork(
      env,
      "computer_use_set_checkbox",
      [op](uint64_t expectedCancelSeq) -> WorkerResult {
        return RunAxCheckboxWorkerCore(op, expectedCancelSeq);
      });
}

napi_value SetScopedCheckboxState(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 1) {
    return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "setScopedCheckboxState requires an options object"));
  }
  napi_valuetype vt = napi_undefined;
  napi_typeof(env, argv[0], &vt);
  if (vt != napi_object) {
    return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "setScopedCheckboxState argument must be an object"));
  }

  AxCheckboxOpArgs op;
  op.scopedMode = true;
  napi_value pidVal = nullptr;
  if (napi_get_named_property(env, argv[0], "pid", &pidVal) != napi_ok ||
      napi_get_value_int32(env, pidVal, &op.pid) != napi_ok || op.pid <= 0) {
    return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "setScopedCheckboxState requires positive integer pid"));
  }
  if (!ReadJsOptionalStringProp(env, argv[0], "operationId", &op.operationId) ||
      !ReadJsOptionalStringProp(env, argv[0], "targetKey", &op.targetKey) ||
      !ReadJsOptionalStringProp(env, argv[0], "windowTitle", &op.windowTitle) ||
      !ReadJsOptionalStringProp(env, argv[0], "windowIdentifier", &op.windowIdentifier) ||
      !ReadJsOptionalStringProp(env, argv[0], "elementIdentifier", &op.elementIdentifier) ||
      !ReadJsOptionalStringProp(env, argv[0], "elementTitle", &op.elementTitle) ||
      !ReadJsRequiredBoolProp(env, argv[0], "expectedChecked", &op.expectedChecked) ||
      !ReadJsRequiredBoolProp(env, argv[0], "targetChecked", &op.targetChecked)) {
    return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "Invalid setScopedCheckboxState fields"));
  }
  if (op.operationId.empty() || op.targetKey.empty()) {
    return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "setScopedCheckboxState requires operationId and targetKey"));
  }
  if (op.windowTitle.empty() && op.windowIdentifier.empty()) {
    return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "missing_target_identity", "macOS AX setScopedCheckboxState requires windowTitle or windowIdentifier"));
  }
  if (op.elementIdentifier.empty() && op.elementTitle.empty()) {
    return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "missing_target_identity", "macOS AX setScopedCheckboxState requires elementIdentifier or elementTitle"));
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
  napi_value winNumVal = nullptr;
  if (napi_get_named_property(env, argv[0], "windowNumber", &winNumVal) == napi_ok && winNumVal) {
    napi_valuetype wvt = napi_undefined;
    napi_typeof(env, winNumVal, &wvt);
    if (wvt == napi_number) {
      int64_t parsedWinNum = 0;
      if (napi_get_value_int64(env, winNumVal, &parsedWinNum) == napi_ok && parsedWinNum > 0) {
        op.windowNumber = parsedWinNum;
      }
    }
  }
  napi_value baseSeqVal = nullptr;
  if (napi_get_named_property(env, argv[0], "baselineSignalSeq", &baseSeqVal) == napi_ok && baseSeqVal) {
    napi_valuetype svt = napi_undefined;
    napi_typeof(env, baseSeqVal, &svt);
    if (svt == napi_number) {
      int64_t parsedSeq = -1;
      if (napi_get_value_int64(env, baseSeqVal, &parsedSeq) == napi_ok && parsedSeq >= 0) {
        op.hasBaselineSignalSeq = true;
        op.baselineSignalSeq = static_cast<uint64_t>(parsedSeq);
      }
    }
  }
  napi_value baseGenVal = nullptr;
  if (napi_get_named_property(env, argv[0], "baselineMonitorGen", &baseGenVal) == napi_ok && baseGenVal) {
    napi_valuetype gvt = napi_undefined;
    napi_typeof(env, baseGenVal, &gvt);
    if (gvt == napi_number) {
      int64_t parsedGen = 0;
      if (napi_get_value_int64(env, baseGenVal, &parsedGen) == napi_ok && parsedGen > 0) {
        op.baselineMonitorGen = static_cast<uint64_t>(parsedGen);
      }
    }
  }
  if (!op.hasBaselineSignalSeq || op.baselineMonitorGen == 0) {
    return ResolvedPromise(
        env,
        MakeCheckboxSyncPreError(
            env,
            "takeover_signal_evidence_inconsistent",
            "setScopedCheckboxState requires valid baselineSignalSeq and baselineMonitorGen"));
  }
  {
    std::lock_guard<std::mutex> rlk(gTakeoverResolveMutex);
    const uint64_t curWatchGen = gActiveWatchGen.load(std::memory_order_acquire);
    const uint64_t curProd = gProducerState.load(std::memory_order_acquire);
    const uint64_t curProdSeq = (UnpackGen(curProd) == curWatchGen) ? UnpackSeq(curProd) : 0;
    const uint64_t maxKnownSeq = (gResolvedActiveGen == curWatchGen) ? std::max(gResolvedLatestSeq, curProdSeq) : curProdSeq;
    if (op.baselineMonitorGen != curWatchGen || op.baselineSignalSeq > maxKnownSeq) {
      return ResolvedPromise(
          env,
          MakeCheckboxSyncPreError(
              env,
              "takeover_signal_evidence_inconsistent",
              "setScopedCheckboxState baseline watch generation or signal cursor is inconsistent with native monitor"));
    }
  }
  op.deadlineMs = NowMs() + timeoutMs;
  op.enqueueEpoch = gControlEpoch.load(std::memory_order_acquire);
  op.expectedEmergencySeq = gGlobalEmergencySeq.load(std::memory_order_acquire);
  InstallMainThreadFocusObserverIfNeeded();
  RefreshMainThreadFocusSnapshot(false, 0);

  // Register synchronously BEFORE libuv threadpool handoff so an early cancelScopedDirectUi(opId)
  // arriving before the worker starts can NEVER be dropped!
  auto preState = std::make_shared<ScopedDirectUiOpState>();
  {
    std::lock_guard<std::mutex> slk(gScopedDirectUiMutex);
    if (gCancelledScopedOpIds.count(op.operationId) > 0 ||
        gGlobalEmergencySeq.load(std::memory_order_acquire) != op.expectedEmergencySeq) {
      return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "cancelled", "Scoped Direct-UI operation was cancelled prior to enqueue."));
    }
    if (gScopedActiveTargetKeys.count(op.targetKey) > 0) {
      return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "target_window_conflict", "Target window already has an active concurrent macOS AX operation."));
    }
    gScopedActiveTargetKeys.insert(op.targetKey);
    gScopedDirectUiStates[op.operationId] = preState;
  }
  op.preRegisteredState = preState;

  return ScheduleAsyncWork(
      env,
      "computer_use_set_scoped_checkbox",
      [op](uint64_t expectedCancelSeq) -> WorkerResult {
        return RunAxCheckboxWorkerCore(op, expectedCancelSeq);
      });
}

napi_value CancelScopedDirectUi(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 1) {
    return MakeErrorResult(env, "invalid_arguments", "cancelScopedDirectUi requires operationId");
  }
  std::string opId;
  size_t len = 0;
  if (napi_get_value_string_utf8(env, argv[0], nullptr, 0, &len) != napi_ok || len == 0 || len > 128) {
    return MakeErrorResult(env, "invalid_arguments", "cancelScopedDirectUi requires non-empty operationId string");
  }
  opId.resize(len);
  napi_get_value_string_utf8(env, argv[0], &opId[0], len + 1, &len);

  bool matched = false;
  bool abortedBeforeDispatch = false;
  {
    std::lock_guard<std::mutex> slk(gScopedDirectUiMutex);
    RememberCancelledScopedOpLocked(opId);
    auto it = gScopedDirectUiStates.find(opId);
    if (it != gScopedDirectUiStates.end() && it->second) {
      matched = true;
      it->second->cancelRequested.store(true, std::memory_order_release);
      int expected = static_cast<int>(DirectDispatchPhase::PreDispatch);
      abortedBeforeDispatch = it->second->phase.compare_exchange_strong(
          expected, static_cast<int>(DirectDispatchPhase::AbortedBeforeDispatch), std::memory_order_acq_rel);
    }
  }
  napi_value res = MakeOkResult(env);
  SetPropBool(env, res, "matched", matched);
  SetPropBool(env, res, "abortedBeforeDispatch", abortedBeforeDispatch);
  return res;
}

napi_value ReadMonotonicUptimeRawNsApi(napi_env env, napi_callback_info /*info*/) {
  napi_value obj;
  napi_create_object(env, &obj);
  SetPropBool(env, obj, "ok", true);
  SetPropString(env, obj, "clockSource", "darwin_clock_uptime_raw_ns");
  SetPropString(env, obj, "nowNs", std::to_string(NowUptimeRawNs()));
  return obj;
}

// ---- Product Independent Window-Scoped Direct-UI (List, Single-Window Capture, AX Tree, Scoped Semantic Actions) ----

std::string ToLowerAscii(const std::string& input) {
  std::string out = input;
  for (char& c : out) {
    if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
  }
  return out;
}

std::string TruncateUtf8Safe(const std::string& s, size_t maxBytes) {
  if (s.size() <= maxBytes) return s;
  size_t end = maxBytes;
  while (end > 0 && (static_cast<unsigned char>(s[end]) & 0xC0) == 0x80) {
    end -= 1;
  }
  return s.substr(0, end);
}

void ResolveProcessIdentityThreadSafe(int32_t pid, std::string* outBundleId, std::string* outAppName) {
  if (pid <= 0) return;
  @autoreleasepool {
    NSRunningApplication* app = [NSRunningApplication runningApplicationWithProcessIdentifier:static_cast<pid_t>(pid)];
    if (app) {
      if (outBundleId && outBundleId->empty() && app.bundleIdentifier) {
        *outBundleId = [app.bundleIdentifier UTF8String] ?: "";
      }
      if (outAppName && outAppName->empty() && app.localizedName) {
        *outAppName = [app.localizedName UTF8String] ?: "";
      }
    }
  }
}

bool IsSensitiveMacosProcess(int32_t pid, const std::string& rawBundleId, const std::string& rawAppName) {
  std::string bid = rawBundleId;
  std::string name = rawAppName;
  if (bid.empty() || name.empty()) {
    ResolveProcessIdentityThreadSafe(pid, &bid, &name);
  }
  const std::string lb = ToLowerAscii(bid);
  const std::string ln = ToLowerAscii(name);

  static const char* kDeniedBundlePrefixes[] = {
      "com.apple.loginwindow",
      "com.apple.securityagent",
      "com.apple.coreservicesuiagent",
      "com.apple.localauthentication.uiagent",
      "com.apple.usernotificationcenter",
      "com.apple.screensaver.engine",
      "com.apple.keychainaccess",
      "com.apple.passwords",
      "com.apple.dock",
      "com.apple.windowmanager",
      "com.apple.controlcenter",
      "com.apple.notificationcenterui",
      "com.apple.spotlight",
      "com.apple.systemuiserver",
      "com.1password",
      "com.agilebits.onepassword",
      "com.bitwarden",
      "org.keepassxc",
      "com.dashlane",
      "com.lastpass",
      "in.sinew.enpass",
      "com.authy",
  };
  for (const char* prefix : kDeniedBundlePrefixes) {
    if (!lb.empty() && lb.rfind(prefix, 0) == 0) {
      return true;
    }
  }

  static const char* kDeniedAppNames[] = {
      "loginwindow",
      "securityagent",
      "coreservicesuiagent",
      "screensaverengine",
      "keychain access",
      "passwords",
      "1password",
      "bitwarden",
      "keepassxc",
      "dashlane",
      "lastpass",
      "enpass",
      "windowserver",
      "dock",
      "control center",
      "notification center",
      "spotlight",
      "systemuiserver",
  };
  for (const char* denied : kDeniedAppNames) {
    if (!ln.empty() && (ln == denied || ln.find(denied) != std::string::npos)) {
      return true;
    }
  }
  return false;
}

bool IsSensitiveAxElement(const std::string& role, const std::string& subrole, const std::string& roleDesc) {
  const std::string lr = ToLowerAscii(role);
  const std::string ls = ToLowerAscii(subrole);
  const std::string ld = ToLowerAscii(roleDesc);
  if (lr == "axsecuretextfield" || lr == "axsecuretextarea" ||
      ls == "axsecuretextfield" || ls == "axsecuretextarea") {
    return true;
  }
  if (ld.find("secure text") != std::string::npos || ld.find("password") != std::string::npos) {
    return true;
  }
  return false;
}

std::vector<std::string> CopyAxActionNamesVec(AXUIElementRef el) {
  std::vector<std::string> out;
  if (!el) return out;
  CFArrayRef actions = nullptr;
  if (AXUIElementCopyActionNames(el, &actions) != kAXErrorSuccess || !actions) {
    return out;
  }
  ScopedCFRef<CFArrayRef> guard(actions);
  const CFIndex count = CFArrayGetCount(actions);
  for (CFIndex i = 0; i < count; ++i) {
    CFTypeRef item = CFArrayGetValueAtIndex(actions, i);
    if (item && CFGetTypeID(item) == CFStringGetTypeID()) {
      out.push_back(CFStringToUtf8(static_cast<CFStringRef>(item)));
    }
  }
  return out;
}

bool HasAxActionName(const std::vector<std::string>& actions, const char* target) {
  return std::find(actions.begin(), actions.end(), target) != actions.end();
}

bool IsAxValueSettableRole(const std::string& role) {
  return role == "AXTextField" || role == "AXTextArea" || role == "AXComboBox" ||
         role == "AXSearchField" || role == "AXSlider";
}

// Resolve exact AXWindow element for (pid, windowNumber, optional windowIdentifier, optional windowTitle).
struct ResolvedAxWindowMatch {
  bool ok = false;
  std::string errorCode;
  std::string error;
  ScopedCFRef<AXUIElementRef> appEl;
  ScopedCFRef<AXUIElementRef> winEl;
  int64_t resolvedWindowId = 0;
  std::string matchedTitle;
  std::string matchedIdentifier;
  CGRect bounds = CGRectZero;
};

bool QueryExactCgWindowBoundsForPid(int32_t pid, int64_t windowNumber, CGRect* outBounds) {
  if (outBounds) *outBounds = CGRectZero;
  if (pid <= 0 || windowNumber <= 0 || windowNumber > static_cast<int64_t>(std::numeric_limits<uint32_t>::max())) {
    return false;
  }
  CFArrayRef winList = CGWindowListCopyWindowInfo(
      kCGWindowListOptionIncludingWindow, static_cast<CGWindowID>(windowNumber));
  if (!winList) return false;
  ScopedCFRef<CFArrayRef> guard(winList);
  if (CFArrayGetCount(winList) < 1) return false;
  CFDictionaryRef w = static_cast<CFDictionaryRef>(CFArrayGetValueAtIndex(winList, 0));
  if (!w || CFGetTypeID(w) != CFDictionaryGetTypeID()) return false;
  int32_t wpid = 0;
  int64_t wid = 0;
  int32_t layer = -1;
  CFNumberRef pidNum = static_cast<CFNumberRef>(CFDictionaryGetValue(w, kCGWindowOwnerPID));
  CFNumberRef widNum = static_cast<CFNumberRef>(CFDictionaryGetValue(w, kCGWindowNumber));
  CFNumberRef layerNum = static_cast<CFNumberRef>(CFDictionaryGetValue(w, kCGWindowLayer));
  if (!pidNum || CFGetTypeID(pidNum) != CFNumberGetTypeID() || !CFNumberGetValue(pidNum, kCFNumberSInt32Type, &wpid)) return false;
  if (!widNum || CFGetTypeID(widNum) != CFNumberGetTypeID() || !CFNumberGetValue(widNum, kCFNumberSInt64Type, &wid)) return false;
  if (layerNum && CFGetTypeID(layerNum) == CFNumberGetTypeID()) CFNumberGetValue(layerNum, kCFNumberSInt32Type, &layer);
  if (wpid != pid || wid != windowNumber || layer != 0) return false;
  CFDictionaryRef boundsDict = static_cast<CFDictionaryRef>(CFDictionaryGetValue(w, kCGWindowBounds));
  CGRect cgRect = CGRectZero;
  if (!boundsDict || CFGetTypeID(boundsDict) != CFDictionaryGetTypeID() ||
      !CGRectMakeWithDictionaryRepresentation(boundsDict, &cgRect)) {
    return false;
  }
  if (outBounds) *outBounds = cgRect;
  return true;
}

ResolvedAxWindowMatch ResolveTargetAxWindowForPid(
    int32_t pid,
    int64_t windowNumber,
    const std::string& windowIdentifier,
    const std::string& windowTitle,
    int64_t deadlineMs) {
  ResolvedAxWindowMatch out;
  ScopedCFRef<AXUIElementRef> appEl(AXUIElementCreateApplication(static_cast<pid_t>(pid)));
  if (!appEl) {
    out.errorCode = "target_not_found";
    out.error = "Failed to create AXUIElement for target PID.";
    return out;
  }
  ApplyAxRemainingTimeout(appEl.ref, deadlineMs);

  CFTypeRef rawWindows = nullptr;
  const AXError winErr = AXUIElementCopyAttributeValue(appEl.ref, kAXWindowsAttribute, &rawWindows);
  if (winErr == kAXErrorAPIDisabled) {
    out.errorCode = "accessibility_denied";
    out.error = "macOS Accessibility API is disabled for this process.";
    return out;
  }
  if (winErr != kAXErrorSuccess || !rawWindows || CFGetTypeID(rawWindows) != CFArrayGetTypeID()) {
    if (rawWindows) CFRelease(rawWindows);
    out.errorCode = "target_not_found";
    out.error = "Unable to enumerate AX windows for target PID (" + AxErrorToString(winErr) + ").";
    return out;
  }
  ScopedCFRef<CFArrayRef> windowsArr(static_cast<CFArrayRef>(rawWindows));
  const CFIndex winCount = CFArrayGetCount(windowsArr.ref);

  CGRect exactCgBounds = CGRectZero;
  const bool hasExactCgBounds = (windowNumber > 0) && QueryExactCgWindowBoundsForPid(pid, windowNumber, &exactCgBounds);

  int matchedCount = 0;
  int titleMismatchSkipped = 0;
  int idMismatchSkipped = 0;
  ScopedCFRef<AXUIElementRef> matchedWin;
  int64_t matchedWinId = 0;
  std::string matchedTitle;
  std::string matchedIdentifier;
  CGRect matchedBounds = CGRectZero;

  for (CFIndex i = 0; i < winCount; ++i) {
    if (NowMs() >= deadlineMs) {
      out.errorCode = "operation_timeout";
      out.error = "Timed out enumerating target AX windows.";
      return out;
    }
    CFTypeRef item = CFArrayGetValueAtIndex(windowsArr.ref, i);
    if (!item || CFGetTypeID(item) != AXUIElementGetTypeID()) continue;
    AXUIElementRef winEl = static_cast<AXUIElementRef>(item);
    ApplyAxRemainingTimeout(winEl, deadlineMs);

    std::string wTitle;
    std::string wIdent;
    CopyAxStringAttr(winEl, kAXTitleAttribute, &wTitle);
    CopyAxStringAttr(winEl, kAXIdentifierAttribute, &wIdent);
    CGRect axRect = CGRectZero;
    const bool hasAxRect = CopyAxWindowBounds(winEl, &axRect);
    int64_t cgWinId = 0;
    if (windowNumber > 0 && hasExactCgBounds && hasAxRect &&
        std::fabs(exactCgBounds.origin.x - axRect.origin.x) <= 2.0 &&
        std::fabs(exactCgBounds.origin.y - axRect.origin.y) <= 2.0 &&
        std::fabs(exactCgBounds.size.width - axRect.size.width) <= 2.0 &&
        std::fabs(exactCgBounds.size.height - axRect.size.height) <= 2.0) {
      cgWinId = windowNumber;
    } else {
      cgWinId = ResolvePublicCgWindowIdForAxWindow(pid, winEl);
    }

    bool matches = true;
    if (windowNumber > 0) {
      if (cgWinId <= 0 || cgWinId != windowNumber) matches = false;
    }
    if (matches && !windowIdentifier.empty() && wIdent != windowIdentifier) {
      matches = false;
      idMismatchSkipped += 1;
    }
    if (matches && !windowTitle.empty() && wTitle != windowTitle) {
      matches = false;
      titleMismatchSkipped += 1;
    }
    if (!matches) continue;

    matchedCount += 1;
    if (matchedCount == 1) {
      CFRetain(winEl);
      matchedWin.reset(winEl);
      matchedWinId = cgWinId;
      matchedTitle = wTitle;
      matchedIdentifier = wIdent;
      matchedBounds = hasAxRect ? axRect : exactCgBounds;
    }
  }

  if (matchedCount == 0 || !matchedWin) {
    out.errorCode = "target_not_found";
    out.error = "Pinned target window was not found via macOS AX (ax_windows=" + std::to_string(winCount) +
                ", cg_found=" + (hasExactCgBounds ? "1" : "0") +
                ", title_mismatch=" + std::to_string(titleMismatchSkipped) +
                ", id_mismatch=" + std::to_string(idMismatchSkipped) + ").";
    return out;
  }
  if (matchedCount > 1) {
    out.errorCode = "ambiguous_target";
    out.error = "Multiple macOS AX windows matched pinned target criteria; refusing ambiguous operation.";
    return out;
  }

  out.ok = true;
  out.appEl = std::move(appEl);
  out.winEl = std::move(matchedWin);
  out.resolvedWindowId = matchedWinId > 0 ? matchedWinId : windowNumber;
  out.matchedTitle = std::move(matchedTitle);
  out.matchedIdentifier = std::move(matchedIdentifier);
  out.bounds = matchedBounds;
  return out;
}

// ---- 1) listWindows ----

struct ListedWindowInfo {
  int64_t windowId = 0;
  int32_t pid = 0;
  std::string appName;
  std::string bundleId;
  std::string title;
  double x = 0.0;
  double y = 0.0;
  double width = 0.0;
  double height = 0.0;
  bool isOnScreen = true;
};

struct ListWindowsResult {
  bool ok = false;
  std::string errorCode;
  std::string error;
  bool axTrusted = false;
  bool screenRecordingGranted = false;
  bool exactLookup = false;
  int32_t filteredSensitiveCount = 0;
  std::vector<ListedWindowInfo> windows;
};

napi_value ListWindowsApi(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);

  std::unordered_set<int64_t> excludeIds;
  int32_t maxWindows = 48;
  bool includeOffscreen = false;
  int32_t targetPid = 0;
  int64_t targetWindowId = 0;

  if (argc >= 1) {
    napi_valuetype vt = napi_undefined;
    napi_typeof(env, argv[0], &vt);
    if (vt == napi_object) {
      napi_value exVal = nullptr;
      if (napi_get_named_property(env, argv[0], "excludeWindowIds", &exVal) == napi_ok && exVal) {
        bool isArr = false;
        if (napi_is_array(env, exVal, &isArr) == napi_ok && isArr) {
          uint32_t len = 0;
          napi_get_array_length(env, exVal, &len);
          for (uint32_t i = 0; i < std::min<uint32_t>(len, 64); ++i) {
            napi_value elem = nullptr;
            int64_t wid = 0;
            if (napi_get_element(env, exVal, i, &elem) == napi_ok &&
                napi_get_value_int64(env, elem, &wid) == napi_ok && wid > 0) {
              excludeIds.insert(wid);
            }
          }
        }
      }
      napi_value maxVal = nullptr;
      int32_t parsedMax = 48;
      if (napi_get_named_property(env, argv[0], "maxWindows", &maxVal) == napi_ok &&
          napi_get_value_int32(env, maxVal, &parsedMax) == napi_ok) {
        maxWindows = std::clamp(parsedMax, 1, 64);
      }
      napi_value offVal = nullptr;
      bool parsedOff = false;
      if (napi_get_named_property(env, argv[0], "includeOffscreen", &offVal) == napi_ok &&
          napi_get_value_bool(env, offVal, &parsedOff) == napi_ok) {
        includeOffscreen = parsedOff;
      }
      napi_value tpVal = nullptr;
      int32_t parsedTargetPid = 0;
      if (napi_get_named_property(env, argv[0], "targetPid", &tpVal) == napi_ok && tpVal &&
          napi_get_value_int32(env, tpVal, &parsedTargetPid) == napi_ok && parsedTargetPid > 0) {
        targetPid = parsedTargetPid;
      }
      napi_value twVal = nullptr;
      int64_t parsedTargetWid = 0;
      if (napi_get_named_property(env, argv[0], "targetWindowId", &twVal) == napi_ok && twVal &&
          napi_get_value_int64(env, twVal, &parsedTargetWid) == napi_ok && parsedTargetWid > 0) {
        targetWindowId = parsedTargetWid;
      }
    }
  }

  return ScheduleCustomAsyncWork<ListWindowsResult>(
      env,
      "computer_use_list_windows",
      [excludeIds = std::move(excludeIds), maxWindows, includeOffscreen, targetPid, targetWindowId](uint64_t) -> ListWindowsResult {
        ListWindowsResult res;
        const SessionState sess = QuerySessionState();
        if (!sess.onConsole || sess.screenLocked) {
          res.errorCode = "session_locked";
          res.error = "macOS GUI session is locked or inactive; cannot list windows.";
          return res;
        }
        res.axTrusted = AXIsProcessTrusted();
        res.screenRecordingGranted = CGPreflightScreenCaptureAccess();

        const bool exactLookup = (targetWindowId > 0);
        res.exactLookup = exactLookup;
        if (exactLookup && targetWindowId > static_cast<int64_t>(std::numeric_limits<uint32_t>::max())) {
          res.ok = true;
          return res;
        }

        const CGWindowListOption opts = exactLookup
            ? kCGWindowListOptionIncludingWindow
            : ((includeOffscreen ? kCGWindowListOptionAll : kCGWindowListOptionOnScreenOnly) |
               kCGWindowListExcludeDesktopElements);
        const CGWindowID queryWid = exactLookup ? static_cast<CGWindowID>(targetWindowId) : kCGNullWindowID;
        CFArrayRef winList = CGWindowListCopyWindowInfo(opts, queryWid);
        if (!winList) {
          res.errorCode = "window_list_unavailable";
          res.error = "CGWindowListCopyWindowInfo returned null.";
          return res;
        }
        ScopedCFRef<CFArrayRef> guard(winList);
        const CFIndex count = CFArrayGetCount(winList);
        for (CFIndex i = 0; i < count && static_cast<int32_t>(res.windows.size()) < maxWindows; ++i) {
          CFDictionaryRef w = static_cast<CFDictionaryRef>(CFArrayGetValueAtIndex(winList, i));
          if (!w || CFGetTypeID(w) != CFDictionaryGetTypeID()) continue;

          int32_t layer = -1;
          CFNumberRef layerNum = static_cast<CFNumberRef>(CFDictionaryGetValue(w, kCGWindowLayer));
          if (layerNum && CFGetTypeID(layerNum) == CFNumberGetTypeID()) {
            CFNumberGetValue(layerNum, kCFNumberSInt32Type, &layer);
          }
          if (layer != 0) continue;

          double alpha = 1.0;
          CFNumberRef alphaNum = static_cast<CFNumberRef>(CFDictionaryGetValue(w, kCGWindowAlpha));
          if (alphaNum && CFGetTypeID(alphaNum) == CFNumberGetTypeID()) {
            CFNumberGetValue(alphaNum, kCFNumberDoubleType, &alpha);
          }
          if (alpha <= 0.01) continue;

          int32_t pid = 0;
          int64_t wid = 0;
          CFNumberRef pidNum = static_cast<CFNumberRef>(CFDictionaryGetValue(w, kCGWindowOwnerPID));
          CFNumberRef widNum = static_cast<CFNumberRef>(CFDictionaryGetValue(w, kCGWindowNumber));
          if (pidNum && CFGetTypeID(pidNum) == CFNumberGetTypeID()) CFNumberGetValue(pidNum, kCFNumberSInt32Type, &pid);
          if (widNum && CFGetTypeID(widNum) == CFNumberGetTypeID()) CFNumberGetValue(widNum, kCFNumberSInt64Type, &wid);
          if (pid <= 0 || wid <= 0) continue;
          if (exactLookup && wid != targetWindowId) continue;
          if (targetPid > 0 && pid != targetPid) continue;
          if (excludeIds.count(wid) > 0) continue;

          CGRect rect = CGRectZero;
          CFDictionaryRef boundsDict = static_cast<CFDictionaryRef>(CFDictionaryGetValue(w, kCGWindowBounds));
          if (!boundsDict || CFGetTypeID(boundsDict) != CFDictionaryGetTypeID() ||
              !CGRectMakeWithDictionaryRepresentation(boundsDict, &rect)) {
            continue;
          }
          if (rect.size.width < 20.0 || rect.size.height < 20.0) continue;

          std::string ownerName;
          CFStringRef ownerRef = static_cast<CFStringRef>(CFDictionaryGetValue(w, kCGWindowOwnerName));
          if (ownerRef && CFGetTypeID(ownerRef) == CFStringGetTypeID()) {
            ownerName = CFStringToUtf8(ownerRef);
          }
          std::string bundleId;
          ResolveProcessIdentityThreadSafe(pid, &bundleId, &ownerName);

          if (IsSensitiveMacosProcess(pid, bundleId, ownerName)) {
            res.filteredSensitiveCount += 1;
            continue;
          }

          std::string title;
          CFStringRef nameRef = static_cast<CFStringRef>(CFDictionaryGetValue(w, kCGWindowName));
          if (nameRef && CFGetTypeID(nameRef) == CFStringGetTypeID()) {
            title = TruncateUtf8Safe(CFStringToUtf8(nameRef), 160);
          }

          bool isOnScreen = (!exactLookup && !includeOffscreen);
          CFBooleanRef onScreenRef = static_cast<CFBooleanRef>(CFDictionaryGetValue(w, kCGWindowIsOnscreen));
          if (onScreenRef && CFGetTypeID(onScreenRef) == CFBooleanGetTypeID()) {
            isOnScreen = CFBooleanGetValue(onScreenRef) ? true : false;
          }

          ListedWindowInfo item;
          item.windowId = wid;
          item.pid = pid;
          item.appName = TruncateUtf8Safe(ownerName, 128);
          item.bundleId = TruncateUtf8Safe(bundleId, 160);
          item.title = std::move(title);
          item.x = rect.origin.x;
          item.y = rect.origin.y;
          item.width = rect.size.width;
          item.height = rect.size.height;
          item.isOnScreen = isOnScreen;
          res.windows.push_back(std::move(item));
        }
        res.ok = true;
        return res;
      },
      [](napi_env env, const ListWindowsResult& r) -> napi_value {
        if (!r.ok) {
          return MakeErrorResult(env, r.errorCode, r.error);
        }
        napi_value obj = MakeOkResult(env);
        SetPropBool(env, obj, "axTrusted", r.axTrusted);
        SetPropBool(env, obj, "screenRecordingGranted", r.screenRecordingGranted);
        SetPropBool(env, obj, "exactLookup", r.exactLookup);
        SetPropInt32(env, obj, "filteredSensitiveCount", r.filteredSensitiveCount);
        napi_value arr;
        napi_create_array_with_length(env, r.windows.size(), &arr);
        for (size_t i = 0; i < r.windows.size(); ++i) {
          const auto& w = r.windows[i];
          napi_value item;
          napi_create_object(env, &item);
          SetPropInt64(env, item, "window_id", w.windowId);
          SetPropInt32(env, item, "pid", w.pid);
          SetPropString(env, item, "app_name", w.appName);
          SetPropString(env, item, "bundle_id", w.bundleId);
          SetPropString(env, item, "title", w.title);
          SetPropBool(env, item, "is_on_screen", w.isOnScreen);
          napi_value b;
          napi_create_object(env, &b);
          SetPropDouble(env, b, "x", w.x);
          SetPropDouble(env, b, "y", w.y);
          SetPropDouble(env, b, "width", w.width);
          SetPropDouble(env, b, "height", w.height);
          napi_set_named_property(env, item, "bounds", b);
          napi_set_element(env, arr, static_cast<uint32_t>(i), item);
        }
        napi_set_named_property(env, obj, "windows", arr);
        return obj;
      });
}

// ---- 2) captureWindow (ScreenCaptureKit desktop-independent single-window PNG) ----

struct CaptureWindowResult {
  bool ok = false;
  std::string errorCode;
  std::string error;
  std::string base64;
  int64_t windowId = 0;
  int32_t pid = 0;
  double x = 0.0;
  double y = 0.0;
  double logicalWidth = 0.0;
  double logicalHeight = 0.0;
  int32_t imageWidth = 0;
  int32_t imageHeight = 0;
  double scaleFactor = 1.0;
};

napi_value CaptureWindowApi(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 1) {
    return ResolvedPromise(env, MakeErrorResult(env, "invalid_arguments", "captureWindow requires an options object."));
  }
  napi_valuetype vt = napi_undefined;
  napi_typeof(env, argv[0], &vt);
  if (vt != napi_object) {
    return ResolvedPromise(env, MakeErrorResult(env, "invalid_arguments", "captureWindow argument must be an object."));
  }
  int32_t pid = 0;
  int64_t windowNumber = 0;
  napi_value pidVal = nullptr;
  napi_value winVal = nullptr;
  if (napi_get_named_property(env, argv[0], "pid", &pidVal) != napi_ok ||
      napi_get_value_int32(env, pidVal, &pid) != napi_ok || pid <= 0) {
    return ResolvedPromise(env, MakeErrorResult(env, "invalid_arguments", "captureWindow requires positive integer pid."));
  }
  if (napi_get_named_property(env, argv[0], "windowNumber", &winVal) != napi_ok ||
      napi_get_value_int64(env, winVal, &windowNumber) != napi_ok || windowNumber <= 0) {
    return ResolvedPromise(env, MakeErrorResult(env, "invalid_arguments", "captureWindow requires positive integer windowNumber."));
  }
  int32_t maxDimension = 1920;
  napi_value maxDimVal = nullptr;
  if (napi_get_named_property(env, argv[0], "maxDimension", &maxDimVal) == napi_ok &&
      napi_get_value_int32(env, maxDimVal, &maxDimension) == napi_ok) {
    maxDimension = std::clamp(maxDimension, 320, 2560);
  }
  int32_t timeoutMs = 4000;
  napi_value timeoutVal = nullptr;
  if (napi_get_named_property(env, argv[0], "timeoutMs", &timeoutVal) == napi_ok &&
      napi_get_value_int32(env, timeoutVal, &timeoutMs) == napi_ok) {
    timeoutMs = std::clamp(timeoutMs, 500, 10000);
  }

  const uint64_t startEmergencySeq = gGlobalEmergencySeq.load(std::memory_order_acquire);

  return ScheduleDedicatedAsyncWork<CaptureWindowResult>(
      env,
      "computer_use_capture_window",
      [pid, windowNumber, maxDimension, timeoutMs, startEmergencySeq](uint64_t) -> CaptureWindowResult {
        CaptureWindowResult res;
        res.pid = pid;
        res.windowId = windowNumber;

        if (gGlobalEmergencySeq.load(std::memory_order_acquire) != startEmergencySeq) {
          res.errorCode = "cancelled";
          res.error = "Window capture cancelled prior to execution.";
          return res;
        }
        if (!CGPreflightScreenCaptureAccess()) {
          res.errorCode = "screen_recording_denied";
          res.error = "macOS Screen Recording permission is not granted for this process.";
          return res;
        }
        const SessionState sess = QuerySessionState();
        if (!sess.onConsole || sess.screenLocked) {
          res.errorCode = "session_locked";
          res.error = "macOS GUI session is locked or inactive; cannot capture window.";
          return res;
        }
        if (IsSensitiveMacosProcess(pid, "", "")) {
          res.errorCode = "sensitive_window_denied";
          res.error = "Refusing to capture a sensitive system or password-manager window.";
          return res;
        }

        if (@available(macOS 14.0, *)) {
          @autoreleasepool {
            const int64_t deadlineMs = NowMs() + timeoutMs;

            struct ScContentWaitState {
              std::mutex mu;
              bool done = false;
              bool abandoned = false;
              SCShareableContent* __strong content = nil;
              NSError* __strong err = nil;
            };
            auto contentState = std::make_shared<ScContentWaitState>();
            dispatch_semaphore_t contentSem = dispatch_semaphore_create(0);

            [SCShareableContent getShareableContentExcludingDesktopWindows:YES
                                                       onScreenWindowsOnly:NO
                                                         completionHandler:^(SCShareableContent* content, NSError* error) {
                                                           {
                                                             std::lock_guard<std::mutex> lk(contentState->mu);
                                                             if (!contentState->abandoned) {
                                                               contentState->content = content;
                                                               contentState->err = error;
                                                               contentState->done = true;
                                                             }
                                                           }
                                                           dispatch_semaphore_signal(contentSem);
                                                         }];

            bool contentGot = false;
            bool contentCancelled = false;
            while (true) {
              if (gGlobalEmergencySeq.load(std::memory_order_acquire) != startEmergencySeq) {
                contentCancelled = true;
                break;
              }
              const int64_t remainMs = deadlineMs - NowMs();
              if (remainMs <= 0) break;
              const int64_t sliceMs = std::min<int64_t>(remainMs, 100);
              if (dispatch_semaphore_wait(contentSem, dispatch_time(DISPATCH_TIME_NOW, sliceMs * NSEC_PER_MSEC)) == 0) {
                contentGot = true;
                break;
              }
            }
            SCShareableContent* capturedContent = nil;
            NSError* contentErr = nil;
            {
              std::lock_guard<std::mutex> lk(contentState->mu);
              if (!contentGot || contentCancelled || !contentState->done) {
                contentState->abandoned = true;
                contentState->content = nil;
                contentState->err = nil;
              } else {
                capturedContent = contentState->content;
                contentErr = contentState->err;
                contentState->content = nil;
                contentState->err = nil;
              }
            }
            if (contentCancelled) {
              res.errorCode = "cancelled";
              res.error = "Window capture cancelled while enumerating ScreenCaptureKit windows.";
              return res;
            }
            if (!contentGot) {
              res.errorCode = "operation_timeout";
              res.error = "Timed out enumerating ScreenCaptureKit shareable windows.";
              return res;
            }
            if (!capturedContent) {
              res.errorCode = "capture_failed";
              res.error = contentErr ? ([contentErr.localizedDescription UTF8String] ?: "ScreenCaptureKit shareable content failed.")
                                     : "ScreenCaptureKit shareable content returned nil.";
              return res;
            }

            SCWindow* matchedWin = nil;
            for (SCWindow* w in capturedContent.windows) {
              if (static_cast<int64_t>(w.windowID) == windowNumber &&
                  w.owningApplication &&
                  static_cast<int32_t>(w.owningApplication.processID) == pid) {
                matchedWin = w;
                break;
              }
            }
            if (!matchedWin) {
              res.errorCode = "target_not_found";
              res.error = "Bound target window was not found in ScreenCaptureKit shareable content.";
              return res;
            }

            std::string scBundle = matchedWin.owningApplication.bundleIdentifier
                                       ? ([matchedWin.owningApplication.bundleIdentifier UTF8String] ?: "")
                                       : "";
            std::string scName = matchedWin.owningApplication.applicationName
                                     ? ([matchedWin.owningApplication.applicationName UTF8String] ?: "")
                                     : "";
            if (IsSensitiveMacosProcess(pid, scBundle, scName)) {
              res.errorCode = "sensitive_window_denied";
              res.error = "Refusing to capture a sensitive system or password-manager window.";
              return res;
            }

            const CGRect frame = matchedWin.frame;
            if (frame.size.width < 1.0 || frame.size.height < 1.0) {
              res.errorCode = "capture_failed";
              res.error = "Target window has degenerate bounds.";
              return res;
            }

            SCContentFilter* filter = [[SCContentFilter alloc] initWithDesktopIndependentWindow:matchedWin];
            const double pointPixelScale = std::clamp<double>(static_cast<double>(filter.pointPixelScale), 1.0, 2.0);
            double outW = std::round(frame.size.width * pointPixelScale);
            double outH = std::round(frame.size.height * pointPixelScale);
            const double maxSide = std::max(outW, outH);
            if (maxSide > static_cast<double>(maxDimension) && maxSide > 0.0) {
              const double ratio = static_cast<double>(maxDimension) / maxSide;
              outW = std::max(1.0, std::round(outW * ratio));
              outH = std::max(1.0, std::round(outH * ratio));
            }

            SCStreamConfiguration* cfg = [[SCStreamConfiguration alloc] init];
            cfg.width = static_cast<size_t>(outW);
            cfg.height = static_cast<size_t>(outH);
            cfg.showsCursor = NO;
            cfg.capturesAudio = NO;
            cfg.ignoreShadowsSingleWindow = YES;

            struct ScShotWaitState {
              std::mutex mu;
              bool done = false;
              bool abandoned = false;
              CGImageRef image = nullptr;
              NSError* __strong err = nil;
              ~ScShotWaitState() {
                if (image) {
                  CGImageRelease(image);
                  image = nullptr;
                }
              }
            };
            auto shotState = std::make_shared<ScShotWaitState>();
            dispatch_semaphore_t shotSem = dispatch_semaphore_create(0);

            [SCScreenshotManager captureImageWithFilter:filter
                                          configuration:cfg
                                      completionHandler:^(CGImageRef image, NSError* error) {
                                        {
                                          std::lock_guard<std::mutex> lk(shotState->mu);
                                          if (!shotState->abandoned) {
                                            if (image) {
                                              shotState->image = CGImageRetain(image);
                                            }
                                            shotState->err = error;
                                            shotState->done = true;
                                          }
                                        }
                                        dispatch_semaphore_signal(shotSem);
                                      }];

            bool shotGot = false;
            bool shotCancelled = false;
            while (true) {
              if (gGlobalEmergencySeq.load(std::memory_order_acquire) != startEmergencySeq) {
                shotCancelled = true;
                break;
              }
              const int64_t remainMs = deadlineMs - NowMs();
              if (remainMs <= 0) break;
              const int64_t sliceMs = std::min<int64_t>(remainMs, 100);
              if (dispatch_semaphore_wait(shotSem, dispatch_time(DISPATCH_TIME_NOW, sliceMs * NSEC_PER_MSEC)) == 0) {
                shotGot = true;
                break;
              }
            }
            CGImageRef capturedImage = nullptr;
            NSError* shotErr = nil;
            {
              std::lock_guard<std::mutex> lk(shotState->mu);
              if (!shotGot || shotCancelled || !shotState->done) {
                shotState->abandoned = true;
                if (shotState->image) {
                  CGImageRelease(shotState->image);
                  shotState->image = nullptr;
                }
                shotState->err = nil;
              } else {
                capturedImage = shotState->image;
                shotState->image = nullptr;  // transfer ownership to imageGuard
                shotErr = shotState->err;
                shotState->err = nil;
              }
            }
            if (shotCancelled) {
              res.errorCode = "cancelled";
              res.error = "Window capture cancelled while awaiting ScreenCaptureKit screenshot.";
              return res;
            }
            if (!shotGot) {
              res.errorCode = "operation_timeout";
              res.error = "Timed out capturing single window via ScreenCaptureKit.";
              return res;
            }
            if (!capturedImage) {
              res.errorCode = "capture_failed";
              res.error = shotErr ? ([shotErr.localizedDescription UTF8String] ?: "ScreenCaptureKit window capture failed.")
                                  : "ScreenCaptureKit returned nil image.";
              return res;
            }
            ScopedCFRef<CGImageRef> imageGuard(capturedImage);

            if (gGlobalEmergencySeq.load(std::memory_order_acquire) != startEmergencySeq) {
              res.errorCode = "cancelled";
              res.error = "Window capture cancelled before PNG encoding.";
              return res;
            }

            CFMutableDataRef pngData = CFDataCreateMutable(kCFAllocatorDefault, 0);
            if (!pngData) {
              res.errorCode = "capture_failed";
              res.error = "Failed to allocate PNG buffer.";
              return res;
            }
            ScopedCFRef<CFMutableDataRef> pngGuard(pngData);

            CGImageDestinationRef dest = CGImageDestinationCreateWithData(pngData, CFSTR("public.png"), 1, nullptr);
            if (!dest) {
              res.errorCode = "capture_failed";
              res.error = "Failed to create PNG image destination.";
              return res;
            }
            ScopedCFRef<CGImageDestinationRef> destGuard(dest);
            CGImageDestinationAddImage(dest, imageGuard.ref, nullptr);
            if (!CGImageDestinationFinalize(dest)) {
              res.errorCode = "capture_failed";
              res.error = "Failed to finalize PNG encoding for window screenshot.";
              return res;
            }

            NSData* nsData = (__bridge NSData*)pngGuard.ref;
            NSString* b64 = [nsData base64EncodedStringWithOptions:0];
            if (!b64 || b64.length == 0) {
              res.errorCode = "capture_failed";
              res.error = "Failed to base64-encode window PNG.";
              return res;
            }

            res.ok = true;
            res.base64 = [b64 UTF8String] ?: "";
            res.x = frame.origin.x;
            res.y = frame.origin.y;
            res.logicalWidth = frame.size.width;
            res.logicalHeight = frame.size.height;
            res.imageWidth = static_cast<int32_t>(CGImageGetWidth(imageGuard.ref));
            res.imageHeight = static_cast<int32_t>(CGImageGetHeight(imageGuard.ref));
            res.scaleFactor = pointPixelScale;
            return res;
          }
        } else {
          res.errorCode = "window_capture_unsupported_os";
          res.error = "Desktop-independent single-window capture requires macOS 14.0+ ScreenCaptureKit.";
          return res;
        }
      },
      [](napi_env env, const CaptureWindowResult& r) -> napi_value {
        if (!r.ok) {
          return MakeErrorResult(env, r.errorCode, r.error);
        }
        napi_value obj = MakeOkResult(env);
        SetPropString(env, obj, "base64", r.base64);
        SetPropString(env, obj, "mime_type", "image/png");
        SetPropInt64(env, obj, "window_id", r.windowId);
        SetPropInt32(env, obj, "pid", r.pid);
        SetPropDouble(env, obj, "origin_x", r.x);
        SetPropDouble(env, obj, "origin_y", r.y);
        SetPropDouble(env, obj, "logical_width", r.logicalWidth);
        SetPropDouble(env, obj, "logical_height", r.logicalHeight);
        SetPropInt32(env, obj, "image_width", r.imageWidth);
        SetPropInt32(env, obj, "image_height", r.imageHeight);
        SetPropDouble(env, obj, "scale_factor", r.scaleFactor);
        SetPropString(env, obj, "coordinate_space", "window_logical");
        return obj;
      });
}

// ---- 3) inspectWindowAxTree (Bounded privacy-filtered AX tree snapshot) ----

struct Layer0WindowSnapshotEntry {
  int32_t pid = 0;
  int64_t windowId = 0;
  CGRect bounds = CGRectZero;
  bool isOnScreen = true;
};

struct TargetPointVisibility {
  bool visibleOnScreen = false;
  std::string visibilityReason = "bounds_unavailable";
  bool hasWindowBounds = false;
  CGRect windowBounds = CGRectZero;
};

std::vector<Layer0WindowSnapshotEntry> SnapshotOnScreenLayer0Windows() {
  std::vector<Layer0WindowSnapshotEntry> list;
  CFArrayRef winList = CGWindowListCopyWindowInfo(
      kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
      kCGNullWindowID);
  if (!winList) return list;
  ScopedCFRef<CFArrayRef> guard(winList);
  const CFIndex count = CFArrayGetCount(winList);
  list.reserve(static_cast<size_t>(std::min<CFIndex>(count, 128)));
  for (CFIndex i = 0; i < count; ++i) {
    CFDictionaryRef w = static_cast<CFDictionaryRef>(CFArrayGetValueAtIndex(winList, i));
    if (!w || CFGetTypeID(w) != CFDictionaryGetTypeID()) continue;
    int32_t layer = -1;
    CFNumberRef layerNum = static_cast<CFNumberRef>(CFDictionaryGetValue(w, kCGWindowLayer));
    if (layerNum && CFGetTypeID(layerNum) == CFNumberGetTypeID()) {
      CFNumberGetValue(layerNum, kCFNumberSInt32Type, &layer);
    }
    if (layer != 0) continue;
    double alpha = 1.0;
    CFNumberRef alphaNum = static_cast<CFNumberRef>(CFDictionaryGetValue(w, kCGWindowAlpha));
    if (alphaNum && CFGetTypeID(alphaNum) == CFNumberGetTypeID()) {
      CFNumberGetValue(alphaNum, kCFNumberDoubleType, &alpha);
    }
    if (alpha <= 0.01) continue;
    int32_t wpid = 0;
    int64_t wnum = 0;
    CFNumberRef pidNum = static_cast<CFNumberRef>(CFDictionaryGetValue(w, kCGWindowOwnerPID));
    CFNumberRef widNum = static_cast<CFNumberRef>(CFDictionaryGetValue(w, kCGWindowNumber));
    if (pidNum && CFGetTypeID(pidNum) == CFNumberGetTypeID()) CFNumberGetValue(pidNum, kCFNumberSInt32Type, &wpid);
    if (widNum && CFGetTypeID(widNum) == CFNumberGetTypeID()) CFNumberGetValue(widNum, kCFNumberSInt64Type, &wnum);
    if (wpid <= 0 || wnum <= 0) continue;
    CGRect rect = CGRectZero;
    CFDictionaryRef boundsDict = static_cast<CFDictionaryRef>(CFDictionaryGetValue(w, kCGWindowBounds));
    if (!boundsDict || CFGetTypeID(boundsDict) != CFDictionaryGetTypeID() ||
        !CGRectMakeWithDictionaryRepresentation(boundsDict, &rect)) {
      continue;
    }
    if (rect.size.width < 1.0 || rect.size.height < 1.0) continue;
    bool isOnScreen = true;
    CFBooleanRef onScreenRef = static_cast<CFBooleanRef>(CFDictionaryGetValue(w, kCGWindowIsOnscreen));
    if (onScreenRef && CFGetTypeID(onScreenRef) == CFBooleanGetTypeID()) {
      isOnScreen = CFBooleanGetValue(onScreenRef) ? true : false;
    }
    if (!isOnScreen) continue;
    list.push_back({wpid, wnum, rect, isOnScreen});
  }
  return list;
}

TargetPointVisibility EvaluateTargetPointVisibility(
    const std::vector<Layer0WindowSnapshotEntry>& zOrderWindows,
    int32_t targetPid,
    int64_t targetWindowId,
    double screenX,
    double screenY) {
  TargetPointVisibility out;
  if (targetPid <= 0 || targetWindowId <= 0 || !std::isfinite(screenX) || !std::isfinite(screenY)) {
    out.visibilityReason = "bounds_unavailable";
    return out;
  }
  const CGPoint pt = CGPointMake(screenX, screenY);
  bool occludedByAbove = false;
  for (const auto& w : zOrderWindows) {
    if (w.pid == targetPid && w.windowId == targetWindowId) {
      out.hasWindowBounds = true;
      out.windowBounds = w.bounds;
      if (w.bounds.size.width < 20.0 || w.bounds.size.height < 20.0) {
        out.visibilityReason = "window_minimized_or_offscreen";
        return out;
      }
      if (!CGRectContainsPoint(w.bounds, pt)) {
        out.visibilityReason = "point_outside_window_bounds";
        return out;
      }
      if (occludedByAbove) {
        out.visibilityReason = "target_point_occluded";
        return out;
      }
      out.visibleOnScreen = true;
      out.visibilityReason = "visible";
      return out;
    }
    if (CGRectContainsPoint(w.bounds, pt)) {
      occludedByAbove = true;
    }
  }
  out.visibilityReason = "window_minimized_or_offscreen";
  return out;
}

struct WindowVisibilityTargetReq {
  int32_t pid = 0;
  int64_t windowId = 0;
};

struct WindowEdgeSegment {
  std::string edge;  // "top" | "bottom" | "left" | "right"
  double start = 0.0;
  double end = 0.0;
  double maxThickness = 4.0;
};

struct WindowVisibilityEntryResult {
  int32_t pid = 0;
  int64_t windowId = 0;
  bool exists = false;
  bool visibleOnScreen = false;
  std::string visibilityReason;
  bool hasBounds = false;
  CGRect bounds = CGRectZero;
  double visibleEdgeLengthPx = 0.0;
  std::vector<WindowEdgeSegment> visibleEdgeSegments;
  std::vector<WindowEdgeSegment> glowEdgeSegments;
  std::vector<CGRect> occluderRects;
};

// Exact 1D interval subtraction over [segStart, segEnd]: removes all covered intervals and
// returns EVERY remaining strictly positive exposed span (no arbitrary 4px/6px cutoff).
std::vector<std::pair<double, double>> SubtractIntervals1D(
    double segStart,
    double segEnd,
    std::vector<std::pair<double, double>> covered) {
  constexpr double kEps = 1e-6;
  std::vector<std::pair<double, double>> out;
  if (!std::isfinite(segStart) || !std::isfinite(segEnd) || (segEnd - segStart) <= kEps) {
    return out;
  }
  std::vector<std::pair<double, double>> clamped;
  clamped.reserve(covered.size());
  for (const auto& iv : covered) {
    const double a = std::max(segStart, iv.first);
    const double b = std::min(segEnd, iv.second);
    if (b - a > kEps) clamped.push_back({a, b});
  }
  if (clamped.empty()) {
    out.push_back({segStart, segEnd});
    return out;
  }
  std::sort(clamped.begin(), clamped.end());
  double cursor = segStart;
  for (const auto& iv : clamped) {
    if (iv.first - cursor > kEps) {
      out.push_back({cursor, iv.first});
    }
    if (iv.second > cursor) {
      cursor = iv.second;
    }
  }
  if (segEnd - cursor > kEps) {
    out.push_back({cursor, segEnd});
  }
  return out;
}

// Computes exact exposed 1D segments along all 4 window edges for a given inward probe band.
// Uses bandPx=1.0 for outer stroke so even a 1px-3px exposed strip is detected, and computes
// each segment's exact inward maxThickness (clamped to [1.0, maxThicknessCap]) so narrow strips
// never spill onto covering windows. Never uses an area-ratio cutoff or center-point check.
std::vector<WindowEdgeSegment> ComputeVisibleEdgeSegments(
    const CGRect& bounds,
    const std::vector<CGRect>& aboveWindows,
    double bandPx,
    double maxThicknessCap = 4.0) {
  constexpr double kEps = 1e-6;
  std::vector<WindowEdgeSegment> segs;
  const double x0 = bounds.origin.x;
  const double y0 = bounds.origin.y;
  const double x1 = x0 + bounds.size.width;
  const double y1 = y0 + bounds.size.height;
  if (bounds.size.width <= kEps || bounds.size.height <= kEps) return segs;
  const double effBandX = std::min(bandPx, bounds.size.width);
  const double effBandY = std::min(bandPx, bounds.size.height);

  std::vector<std::pair<double, double>> covTop;
  std::vector<std::pair<double, double>> covBottom;
  std::vector<std::pair<double, double>> covLeft;
  std::vector<std::pair<double, double>> covRight;
  for (const auto& a : aboveWindows) {
    const double ax0 = a.origin.x;
    const double ay0 = a.origin.y;
    const double ax1 = ax0 + a.size.width;
    const double ay1 = ay0 + a.size.height;
    if (ay0 < y0 + effBandY - kEps && ay1 > y0 + kEps) {
      covTop.push_back({ax0, ax1});
    }
    if (ay0 < y1 - kEps && ay1 > y1 - effBandY + kEps) {
      covBottom.push_back({ax0, ax1});
    }
    if (ax0 < x0 + effBandX - kEps && ax1 > x0 + kEps) {
      covLeft.push_back({ay0, ay1});
    }
    if (ax0 < x1 - kEps && ax1 > x1 - effBandX + kEps) {
      covRight.push_back({ay0, ay1});
    }
  }

  auto computeInwardClearance = [&](const char* edgeName, double s0, double s1) -> double {
    double clearance = maxThicknessCap;
    for (const auto& a : aboveWindows) {
      const double ax0 = a.origin.x;
      const double ay0 = a.origin.y;
      const double ax1 = ax0 + a.size.width;
      const double ay1 = ay0 + a.size.height;
      if (std::strcmp(edgeName, "top") == 0) {
        if (ax1 > s0 + kEps && ax0 < s1 - kEps && ay0 >= y0 - kEps && ay0 < y0 + clearance) {
          clearance = std::min(clearance, std::max(bandPx, ay0 - y0));
        }
      } else if (std::strcmp(edgeName, "bottom") == 0) {
        if (ax1 > s0 + kEps && ax0 < s1 - kEps && ay1 <= y1 + kEps && ay1 > y1 - clearance) {
          clearance = std::min(clearance, std::max(bandPx, y1 - ay1));
        }
      } else if (std::strcmp(edgeName, "left") == 0) {
        if (ay1 > s0 + kEps && ay0 < s1 - kEps && ax0 >= x0 - kEps && ax0 < x0 + clearance) {
          clearance = std::min(clearance, std::max(bandPx, ax0 - x0));
        }
      } else if (std::strcmp(edgeName, "right") == 0) {
        if (ay1 > s0 + kEps && ay0 < s1 - kEps && ax1 <= x1 + kEps && ax1 > x1 - clearance) {
          clearance = std::min(clearance, std::max(bandPx, x1 - ax1));
        }
      }
    }
    return std::max(bandPx, clearance);
  };

  auto appendEdge = [&](const char* edgeName, double s0, double s1, const std::vector<std::pair<double, double>>& cov) {
    const auto visible = SubtractIntervals1D(s0, s1, cov);
    for (const auto& iv : visible) {
      segs.push_back({edgeName, iv.first, iv.second, computeInwardClearance(edgeName, iv.first, iv.second)});
    }
  };
  appendEdge("top", x0, x1, covTop);
  appendEdge("bottom", x0, x1, covBottom);
  appendEdge("left", y0, y1, covLeft);
  appendEdge("right", y0, y1, covRight);
  return segs;
}

// Shared honest z-order edge-visibility evaluator used by BOTH QueryWindowsVisibilityApi and InspectWindowAxTreeApi:
// - NEVER uses an area-ratio cutoff (like 15%) or single center-point test.
// - Subtracts ALL non-overlay layer-0 windows above target from the 4 edge intervals.
// - Any exposed edge segment (>= 6px total) -> visibleOnScreen=true (visible / partially_occluded) with exact segments!
// - All 4 edges 100% covered -> visibleOnScreen=false, visibilityReason="window_occluded" (show status chip only).
WindowVisibilityEntryResult EvaluateWindowVisibilityWithOccluders(
    const std::vector<Layer0WindowSnapshotEntry>& zOrderSnap,
    int32_t targetPid,
    int64_t targetWindowId,
    const std::unordered_set<int64_t>& excludeIds) {
  WindowVisibilityEntryResult entry;
  entry.pid = targetPid;
  entry.windowId = targetWindowId;
  bool foundOnScreen = false;
  size_t foundIdx = 0;
  for (size_t i = 0; i < zOrderSnap.size(); ++i) {
    const auto& w = zOrderSnap[i];
    if (excludeIds.count(w.windowId) > 0) continue;
    if (w.pid == targetPid && w.windowId == targetWindowId) {
      foundOnScreen = true;
      foundIdx = i;
      entry.exists = true;
      entry.hasBounds = true;
      entry.bounds = w.bounds;
      break;
    }
  }
  if (!foundOnScreen) {
    CGRect exactRect = CGRectZero;
    if (QueryExactCgWindowBoundsForPid(targetPid, targetWindowId, &exactRect)) {
      entry.exists = true;
      entry.hasBounds = true;
      entry.bounds = exactRect;
      entry.visibleOnScreen = false;
      entry.visibleEdgeLengthPx = 0.0;
      entry.visibilityReason = "window_minimized_or_offscreen";
    } else {
      entry.exists = false;
      entry.visibleOnScreen = false;
      entry.visibleEdgeLengthPx = 0.0;
      entry.visibilityReason = "window_closed";
    }
    return entry;
  }
  if (entry.bounds.size.width < 20.0 || entry.bounds.size.height < 20.0) {
    entry.visibleOnScreen = false;
    entry.visibleEdgeLengthPx = 0.0;
    entry.visibilityReason = "window_minimized_or_offscreen";
    return entry;
  }

  std::vector<CGRect> allAboveIntersecting;
  std::vector<CGRect> cappedOccluders;
  constexpr size_t kMaxSerializedOccluders = 32;
  for (size_t j = 0; j < foundIdx; ++j) {
    const auto& above = zOrderSnap[j];
    if (excludeIds.count(above.windowId) > 0) continue;
    if (above.windowId == targetWindowId) continue;
    const CGRect inter = CGRectIntersection(above.bounds, entry.bounds);
    if (!CGRectIsNull(inter) && !CGRectIsEmpty(inter) && inter.size.width > 0.0 && inter.size.height > 0.0) {
      allAboveIntersecting.push_back(inter);
      if (cappedOccluders.size() < kMaxSerializedOccluders) {
        cappedOccluders.push_back(inter);
      }
    }
  }

  if (allAboveIntersecting.empty()) {
    const double x0 = entry.bounds.origin.x;
    const double y0 = entry.bounds.origin.y;
    const double x1 = x0 + entry.bounds.size.width;
    const double y1 = y0 + entry.bounds.size.height;
    entry.visibleOnScreen = true;
    entry.visibilityReason = "visible";
    entry.visibleEdgeSegments = {
        {"top", x0, x1, 4.0},
        {"bottom", x0, x1, 4.0},
        {"left", y0, y1, 4.0},
        {"right", y0, y1, 4.0},
    };
    entry.glowEdgeSegments = entry.visibleEdgeSegments;
    entry.visibleEdgeLengthPx = 2.0 * (entry.bounds.size.width + entry.bounds.size.height);
    return entry;
  }

  // Probe the outermost 1.0pt edge line so ANY non-zero exposed edge (including 1-5px strips) is preserved!
  auto strokeSegs = ComputeVisibleEdgeSegments(entry.bounds, allAboveIntersecting, 1.0, 4.0);
  double exposedLen = 0.0;
  for (const auto& s : strokeSegs) {
    exposedLen += std::max(0.0, s.end - s.start);
  }
  if (strokeSegs.empty() || exposedLen <= 1e-6) {
    entry.visibleOnScreen = false;
    entry.visibilityReason = "window_occluded";
    entry.visibleEdgeLengthPx = 0.0;
    return entry;
  }

  auto glowSegs = ComputeVisibleEdgeSegments(entry.bounds, allAboveIntersecting, 12.0, 12.0);
  entry.visibleOnScreen = true;
  entry.visibilityReason = "partially_occluded";
  entry.visibleEdgeLengthPx = exposedLen;
  entry.visibleEdgeSegments = std::move(strokeSegs);
  entry.glowEdgeSegments = std::move(glowSegs);
  entry.occluderRects = std::move(cappedOccluders);
  return entry;
}

napi_value EdgeSegmentsToJsArray(napi_env env, const std::vector<WindowEdgeSegment>& segs) {
  napi_value arr;
  napi_create_array_with_length(env, segs.size(), &arr);
  for (size_t i = 0; i < segs.size(); ++i) {
    napi_value s;
    napi_create_object(env, &s);
    SetPropString(env, s, "edge", segs[i].edge);
    SetPropDouble(env, s, "start", segs[i].start);
    SetPropDouble(env, s, "end", segs[i].end);
    SetPropDouble(env, s, "max_thickness", segs[i].maxThickness);
    napi_set_element(env, arr, static_cast<uint32_t>(i), s);
  }
  return arr;
}

napi_value RectVectorToJsArray(napi_env env, const std::vector<CGRect>& rects) {
  napi_value arr;
  napi_create_array_with_length(env, rects.size(), &arr);
  for (size_t i = 0; i < rects.size(); ++i) {
    napi_value r;
    napi_create_object(env, &r);
    SetPropDouble(env, r, "x", rects[i].origin.x);
    SetPropDouble(env, r, "y", rects[i].origin.y);
    SetPropDouble(env, r, "width", rects[i].size.width);
    SetPropDouble(env, r, "height", rects[i].size.height);
    napi_set_element(env, arr, static_cast<uint32_t>(i), r);
  }
  return arr;
}

struct QueryWindowsVisibilityResult {
  bool ok = false;
  std::string errorCode;
  std::string error;
  std::vector<WindowVisibilityEntryResult> windows;
};

napi_value QueryWindowsVisibilityApi(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);

  std::vector<WindowVisibilityTargetReq> targets;
  std::unordered_set<int64_t> excludeIds;

  if (argc >= 1) {
    napi_valuetype vt = napi_undefined;
    napi_typeof(env, argv[0], &vt);
    if (vt == napi_object) {
      napi_value tArr = nullptr;
      if (napi_get_named_property(env, argv[0], "targets", &tArr) == napi_ok && tArr) {
        bool isArr = false;
        if (napi_is_array(env, tArr, &isArr) == napi_ok && isArr) {
          uint32_t len = 0;
          napi_get_array_length(env, tArr, &len);
          for (uint32_t i = 0; i < std::min<uint32_t>(len, 32); ++i) {
            napi_value elem = nullptr;
            if (napi_get_element(env, tArr, i, &elem) != napi_ok || !elem) continue;
            napi_valuetype evt = napi_undefined;
            napi_typeof(env, elem, &evt);
            if (evt != napi_object) continue;
            int32_t tpid = 0;
            int64_t twid = 0;
            napi_value pv = nullptr;
            napi_value wv = nullptr;
            if (napi_get_named_property(env, elem, "pid", &pv) == napi_ok && pv &&
                napi_get_value_int32(env, pv, &tpid) == napi_ok && tpid > 0 &&
                napi_get_named_property(env, elem, "windowId", &wv) == napi_ok && wv &&
                napi_get_value_int64(env, wv, &twid) == napi_ok && twid > 0) {
              targets.push_back({tpid, twid});
            }
          }
        }
      }
      napi_value exVal = nullptr;
      if (napi_get_named_property(env, argv[0], "excludeWindowIds", &exVal) == napi_ok && exVal) {
        bool isArr = false;
        if (napi_is_array(env, exVal, &isArr) == napi_ok && isArr) {
          uint32_t len = 0;
          napi_get_array_length(env, exVal, &len);
          for (uint32_t i = 0; i < std::min<uint32_t>(len, 64); ++i) {
            napi_value elem = nullptr;
            int64_t wid = 0;
            if (napi_get_element(env, exVal, i, &elem) == napi_ok &&
                napi_get_value_int64(env, elem, &wid) == napi_ok && wid > 0) {
              excludeIds.insert(wid);
            }
          }
        }
      }
    }
  }

  return ScheduleDedicatedAsyncWork<QueryWindowsVisibilityResult>(
      env,
      "computer_use_query_windows_visibility",
      [targets = std::move(targets), excludeIds = std::move(excludeIds)](uint64_t) -> QueryWindowsVisibilityResult {
        QueryWindowsVisibilityResult res;
        const SessionState sess = QuerySessionState();
        if (!sess.onConsole || sess.screenLocked) {
          res.errorCode = "session_locked";
          res.error = "macOS GUI session is locked or inactive.";
          return res;
        }
        const std::vector<Layer0WindowSnapshotEntry> zOrderSnap = SnapshotOnScreenLayer0Windows();
        res.windows.reserve(targets.size());
        for (const auto& t : targets) {
          res.windows.push_back(EvaluateWindowVisibilityWithOccluders(zOrderSnap, t.pid, t.windowId, excludeIds));
        }
        res.ok = true;
        return res;
      },
      [](napi_env env, const QueryWindowsVisibilityResult& r) -> napi_value {
        if (!r.ok) {
          return MakeErrorResult(env, r.errorCode, r.error);
        }
        napi_value obj = MakeOkResult(env);
        napi_value arr;
        napi_create_array_with_length(env, r.windows.size(), &arr);
        for (size_t i = 0; i < r.windows.size(); ++i) {
          const auto& w = r.windows[i];
          napi_value item;
          napi_create_object(env, &item);
          SetPropInt32(env, item, "pid", w.pid);
          SetPropInt64(env, item, "window_id", w.windowId);
          SetPropBool(env, item, "exists", w.exists);
          SetPropBool(env, item, "visible_on_screen", w.visibleOnScreen);
          SetPropString(env, item, "visibility_reason", w.visibilityReason);
          SetPropDouble(env, item, "visible_edge_length_px", w.visibleEdgeLengthPx);
          napi_set_named_property(env, item, "visible_edge_segments", EdgeSegmentsToJsArray(env, w.visibleEdgeSegments));
          napi_set_named_property(env, item, "glow_edge_segments", EdgeSegmentsToJsArray(env, w.glowEdgeSegments));
          napi_set_named_property(env, item, "occluder_rects", RectVectorToJsArray(env, w.occluderRects));
          if (w.hasBounds) {
            napi_value b;
            napi_create_object(env, &b);
            SetPropDouble(env, b, "x", w.bounds.origin.x);
            SetPropDouble(env, b, "y", w.bounds.origin.y);
            SetPropDouble(env, b, "width", w.bounds.size.width);
            SetPropDouble(env, b, "height", w.bounds.size.height);
            napi_set_named_property(env, item, "bounds", b);
          }
          napi_set_element(env, arr, static_cast<uint32_t>(i), item);
        }
        napi_set_named_property(env, obj, "windows", arr);
        return obj;
      });
}

struct AxTreeNodeInfo {
  std::vector<int32_t> path;
  int32_t depth = 0;
  std::string role;
  std::string subrole;
  std::string identifier;
  std::string title;
  std::string description;
  bool enabled = true;
  bool focused = false;
  bool secure = false;
  bool valueSettable = false;
  std::string valueKind;  // "none" | "bool" | "number" | "string"
  bool boolValue = false;
  double numberValue = 0.0;
  std::string stringValue;
  bool hasFrame = false;
  double x = 0.0;
  double y = 0.0;
  double width = 0.0;
  double height = 0.0;
  double relX = 0.0;
  double relY = 0.0;
  bool visibleOnScreen = false;
  std::string visibilityReason;
  std::vector<std::string> supportedActions;
};

struct InspectAxTreeResult {
  bool ok = false;
  std::string errorCode;
  std::string error;
  int32_t pid = 0;
  int64_t windowId = 0;
  std::string windowTitle;
  std::string windowIdentifier;
  CGRect windowBounds = CGRectZero;
  bool windowVisibleOnScreen = false;
  std::string windowVisibilityReason;
  double windowVisibleEdgeLengthPx = 0.0;
  std::vector<WindowEdgeSegment> windowVisibleEdgeSegments;
  std::vector<WindowEdgeSegment> windowGlowEdgeSegments;
  std::vector<CGRect> windowOccluderRects;
  bool directUiCapable = false;
  bool onlySystemWindowChrome = false;
  std::string axActivation = "none";
  bool truncated = false;
  int32_t secureFieldsRedacted = 0;
  std::vector<AxTreeNodeInfo> nodes;
};

bool IsSystemWindowChromeNode(const std::string& role, const std::string& subrole, int32_t depth) {
  if (depth == 0 || role == "AXWindow") return true;
  if (subrole == "AXCloseButton" || subrole == "AXMinimizeButton" ||
      subrole == "AXZoomButton" || subrole == "AXFullScreenButton") {
    return true;
  }
  if (depth <= 1 && role == "AXStaticText") return true;
  return false;
}

bool IsKnownChromiumBrowserBundle(const std::string& rawBundleId) {
  const std::string lb = ToLowerAscii(rawBundleId);
  if (lb.empty()) return false;
  static const char* kChromiumBundles[] = {
      "com.google.chrome",
      "org.chromium.chromium",
      "com.microsoft.edgemac",
      "com.brave.browser",
      "company.thebrowser.browser",
      "com.vivaldi.vivaldi",
      "com.operasoftware.opera",
  };
  for (const char* prefix : kChromiumBundles) {
    if (lb == prefix || lb.rfind(std::string(prefix) + ".", 0) == 0) {
      return true;
    }
  }
  return false;
}

void PopulateSafeAxValuePreview(AXUIElementRef el, const std::string& role, AxTreeNodeInfo* out) {
  if (!el || !out || out->secure) return;
  if (role == "AXCheckBox" || out->subrole == "AXSwitch" || out->subrole == "AXToggle") {
    bool checked = false;
    bool unsup = false;
    if (CopyAxCheckboxValue(el, &checked, &unsup)) {
      out->valueKind = "bool";
      out->boolValue = checked;
      return;
    }
  }
  CFTypeRef raw = nullptr;
  if (AXUIElementCopyAttributeValue(el, kAXValueAttribute, &raw) != kAXErrorSuccess || !raw) {
    return;
  }
  ScopedCFRef<CFTypeRef> guard(raw);
  const CFTypeID tid = CFGetTypeID(raw);
  if (tid == CFBooleanGetTypeID()) {
    out->valueKind = "bool";
    out->boolValue = CFBooleanGetValue(static_cast<CFBooleanRef>(raw)) ? true : false;
  } else if (tid == CFNumberGetTypeID()) {
    double v = 0.0;
    if (CFNumberGetValue(static_cast<CFNumberRef>(raw), kCFNumberDoubleType, &v) && std::isfinite(v)) {
      out->valueKind = "number";
      out->numberValue = v;
    }
  } else if (tid == CFStringGetTypeID()) {
    out->valueKind = "string";
    out->stringValue = TruncateUtf8Safe(CFStringToUtf8(static_cast<CFStringRef>(raw)), 160);
  }
}

napi_value InspectWindowAxTreeApi(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 1) {
    return ResolvedPromise(env, MakeErrorResult(env, "invalid_arguments", "inspectWindowAxTree requires an options object."));
  }
  napi_valuetype vt = napi_undefined;
  napi_typeof(env, argv[0], &vt);
  if (vt != napi_object) {
    return ResolvedPromise(env, MakeErrorResult(env, "invalid_arguments", "inspectWindowAxTree argument must be an object."));
  }

  int32_t pid = 0;
  int64_t windowNumber = 0;
  std::string windowTitle;
  std::string windowIdentifier;
  napi_value pidVal = nullptr;
  if (napi_get_named_property(env, argv[0], "pid", &pidVal) != napi_ok ||
      napi_get_value_int32(env, pidVal, &pid) != napi_ok || pid <= 0) {
    return ResolvedPromise(env, MakeErrorResult(env, "invalid_arguments", "inspectWindowAxTree requires positive integer pid."));
  }
  if (pid == static_cast<int32_t>(getpid())) {
    return ResolvedPromise(
        env,
        MakeErrorResult(
            env,
            "self_process_ax_unsupported",
            "In-process macOS AX tree inspection on FlopsDesktop's own window is disabled to avoid Electron V8 background-thread crashes; use the window screenshot instead."));
  }
  napi_value winVal = nullptr;
  if (napi_get_named_property(env, argv[0], "windowNumber", &winVal) == napi_ok && winVal) {
    int64_t parsedWin = 0;
    if (napi_get_value_int64(env, winVal, &parsedWin) == napi_ok && parsedWin > 0) {
      windowNumber = parsedWin;
    }
  }
  if (!ReadJsOptionalStringProp(env, argv[0], "windowTitle", &windowTitle) ||
      !ReadJsOptionalStringProp(env, argv[0], "windowIdentifier", &windowIdentifier)) {
    return ResolvedPromise(env, MakeErrorResult(env, "invalid_arguments", "Invalid windowTitle or windowIdentifier."));
  }
  if (windowNumber <= 0 && windowTitle.empty() && windowIdentifier.empty()) {
    return ResolvedPromise(env, MakeErrorResult(env, "missing_target_identity", "inspectWindowAxTree requires windowNumber, windowIdentifier, or windowTitle."));
  }

  int32_t maxDepth = 10;
  int32_t maxNodes = 120;
  int32_t timeoutMs = 1500;
  napi_value tmpVal = nullptr;
  if (napi_get_named_property(env, argv[0], "maxDepth", &tmpVal) == napi_ok &&
      napi_get_value_int32(env, tmpVal, &maxDepth) == napi_ok) {
    maxDepth = std::clamp(maxDepth, 1, 16);
  }
  if (napi_get_named_property(env, argv[0], "maxNodes", &tmpVal) == napi_ok &&
      napi_get_value_int32(env, tmpVal, &maxNodes) == napi_ok) {
    maxNodes = std::clamp(maxNodes, 1, 250);
  }
  if (napi_get_named_property(env, argv[0], "timeoutMs", &tmpVal) == napi_ok &&
      napi_get_value_int32(env, tmpVal, &timeoutMs) == napi_ok) {
    timeoutMs = std::clamp(timeoutMs, 200, 3000);
  }

  return ScheduleDedicatedAsyncWork<InspectAxTreeResult>(
      env,
      "computer_use_inspect_window_ax_tree",
      [pid, windowNumber, windowTitle, windowIdentifier, maxDepth, maxNodes, timeoutMs](uint64_t) -> InspectAxTreeResult {
        InspectAxTreeResult res;
        res.pid = pid;
        if (pid == static_cast<int32_t>(getpid())) {
          res.errorCode = "self_process_ax_unsupported";
          res.error = "In-process macOS AX tree inspection on FlopsDesktop's own window is disabled for Electron thread safety.";
          return res;
        }
        if (!AXIsProcessTrusted()) {
          res.errorCode = "accessibility_denied";
          res.error = "macOS Accessibility permission is not granted for this process.";
          return res;
        }
        const SessionState sess = QuerySessionState();
        if (!sess.onConsole || sess.screenLocked) {
          res.errorCode = "session_locked";
          res.error = "macOS GUI session is locked; cannot inspect AX tree.";
          return res;
        }
        if (QuerySecureEventInputEnabled()) {
          res.errorCode = "secure_input_active";
          res.error = "macOS Secure Event Input is active; AX inspection blocked.";
          return res;
        }
        std::string targetBundleId;
        std::string targetAppName;
        ResolveProcessIdentityThreadSafe(pid, &targetBundleId, &targetAppName);
        if (IsSensitiveMacosProcess(pid, targetBundleId, targetAppName)) {
          res.errorCode = "sensitive_window_denied";
          res.error = "Refusing to inspect AX tree of a sensitive system or password-manager window.";
          return res;
        }

        const int64_t deadlineMs = NowMs() + timeoutMs;
        ResolvedAxWindowMatch match = ResolveTargetAxWindowForPid(pid, windowNumber, windowIdentifier, windowTitle, deadlineMs);
        if (!match.ok) {
          res.errorCode = match.errorCode;
          res.error = match.error;
          return res;
        }

        res.windowId = match.resolvedWindowId;
        res.windowTitle = TruncateUtf8Safe(match.matchedTitle, 160);
        res.windowIdentifier = TruncateUtf8Safe(match.matchedIdentifier, 160);
        res.windowBounds = match.bounds;
        const std::vector<Layer0WindowSnapshotEntry> zOrderSnap = SnapshotOnScreenLayer0Windows();
        {
          const std::unordered_set<int64_t> emptyExclude;
          const WindowVisibilityEntryResult wvis = EvaluateWindowVisibilityWithOccluders(zOrderSnap, pid, res.windowId, emptyExclude);
          res.windowVisibleOnScreen = wvis.visibleOnScreen;
          res.windowVisibilityReason = wvis.visibilityReason;
          res.windowVisibleEdgeLengthPx = wvis.visibleEdgeLengthPx;
          res.windowVisibleEdgeSegments = wvis.visibleEdgeSegments;
          res.windowGlowEdgeSegments = wvis.glowEdgeSegments;
          res.windowOccluderRects = wvis.occluderRects;
          if (wvis.hasBounds) {
            res.windowBounds = wvis.bounds;
          }
        }

        struct WalkSummary {
          bool hasNonChromeContent = false;
          bool hasActionableNonChrome = false;
          bool sawEmptyWebArea = false;
        };

        auto runBoundedWalk = [&](int64_t walkDeadlineMs) -> WalkSummary {
          res.nodes.clear();
          res.truncated = false;
          res.secureFieldsRedacted = 0;
          res.directUiCapable = false;
          WalkSummary summary;

          struct QueueEntry {
            AXUIElementRef el;  // owned/retained
            std::vector<int32_t> path;
            int32_t depth;
          };
          std::deque<QueueEntry> queue;
          CFRetain(match.winEl.ref);
          queue.push_back({match.winEl.ref, {}, 0});

          int32_t visited = 0;
          constexpr int32_t kMaxVisitedCap = 1600;

          while (!queue.empty()) {
            QueueEntry cur = std::move(queue.front());
            queue.pop_front();
            ScopedCFRef<AXUIElementRef> curGuard(cur.el);

            if (NowMs() >= walkDeadlineMs || visited >= kMaxVisitedCap || static_cast<int32_t>(res.nodes.size()) >= maxNodes) {
              res.truncated = true;
              break;
            }
            visited += 1;
            ApplyAxRemainingTimeout(cur.el, walkDeadlineMs);

            std::string role;
            std::string subrole;
            std::string roleDesc;
            CopyAxStringAttr(cur.el, kAXRoleAttribute, &role);
            CopyAxStringAttr(cur.el, kAXSubroleAttribute, &subrole);
            CopyAxStringAttr(cur.el, kAXRoleDescriptionAttribute, &roleDesc);

            const bool isSecure = IsSensitiveAxElement(role, subrole, roleDesc);
            if (isSecure) {
              res.secureFieldsRedacted += 1;
              summary.hasNonChromeContent = true;
              AxTreeNodeInfo node;
              node.path = cur.path;
              node.depth = cur.depth;
              node.role = role.empty() ? "AXSecureTextField" : TruncateUtf8Safe(role, 64);
              node.subrole = TruncateUtf8Safe(subrole, 64);
              node.enabled = false;
              node.secure = true;
              node.valueKind = "none";
              res.nodes.push_back(std::move(node));
              continue;  // NEVER read value or descend into secure fields!
            }

            std::string ident;
            std::string title;
            std::string desc;
            CopyAxStringAttr(cur.el, kAXIdentifierAttribute, &ident);
            CopyAxStringAttr(cur.el, kAXTitleAttribute, &title);
            CopyAxStringAttr(cur.el, kAXDescriptionAttribute, &desc);

            bool enabled = true;
            CopyAxBoolAttr(cur.el, kAXEnabledAttribute, &enabled);
            bool focused = false;
            CopyAxBoolAttr(cur.el, kAXFocusedAttribute, &focused);

            const std::vector<std::string> rawActions = CopyAxActionNamesVec(cur.el);
            Boolean settable = false;
            bool valueSettable = false;
            if (IsAxValueSettableRole(role) &&
                AXUIElementIsAttributeSettable(cur.el, kAXValueAttribute, &settable) == kAXErrorSuccess) {
              valueSettable = (settable != 0);
            }

            std::vector<std::string> supportedActions;
            if (enabled) {
              if (HasAxActionName(rawActions, "AXPress")) {
                if (role == "AXCheckBox" || subrole == "AXSwitch" || subrole == "AXToggle") {
                  supportedActions.push_back("set_checkbox");
                }
                supportedActions.push_back("press");
              }
              if (valueSettable) {
                supportedActions.push_back("set_value");
              }
              if (HasAxActionName(rawActions, "AXIncrement")) supportedActions.push_back("increment");
              if (HasAxActionName(rawActions, "AXDecrement")) supportedActions.push_back("decrement");
              if (HasAxActionName(rawActions, "AXConfirm")) supportedActions.push_back("confirm");
              if (HasAxActionName(rawActions, "AXCancel")) supportedActions.push_back("cancel");
            }
            if (HasAxActionName(rawActions, "AXScrollToVisible")) {
              supportedActions.push_back("scroll_to_visible");
            }

            const bool isChrome = IsSystemWindowChromeNode(role, subrole, cur.depth);
            if (!isChrome) {
              if (!supportedActions.empty()) {
                summary.hasNonChromeContent = true;
                summary.hasActionableNonChrome = true;
              } else if (role == "AXWebArea" || role == "AXTextField" || role == "AXTextArea" ||
                         role == "AXSearchField" || role == "AXComboBox" || role == "AXCheckBox" ||
                         role == "AXRadioButton" || role == "AXPopUpButton" || role == "AXSlider" ||
                         role == "AXLink" || role == "AXTab" || role == "AXTabGroup" || role == "AXMenuItem" ||
                         role == "AXTable" || role == "AXOutline" || role == "AXList" || role == "AXToolbar") {
                summary.hasNonChromeContent = true;
              }
            }

            const bool isSemanticRole =
                role == "AXStaticText" || role == "AXTextField" || role == "AXTextArea" ||
                role == "AXSearchField" || role == "AXComboBox" || role == "AXButton" ||
                role == "AXCheckBox" || role == "AXRadioButton" || role == "AXPopUpButton" ||
                role == "AXTabGroup" || role == "AXTab" || role == "AXLink" ||
                role == "AXSlider" || role == "AXMenuItem" || role == "AXWebArea" || role == "AXHeading";
            const bool includeNode = (cur.depth == 0) || !supportedActions.empty() || isSemanticRole;
            if (includeNode && static_cast<int32_t>(res.nodes.size()) < maxNodes) {
              AxTreeNodeInfo node;
              node.path = cur.path;
              node.depth = cur.depth;
              node.role = TruncateUtf8Safe(role, 64);
              node.subrole = TruncateUtf8Safe(subrole, 64);
              node.identifier = TruncateUtf8Safe(ident, 160);
              node.title = TruncateUtf8Safe(title, 160);
              node.description = TruncateUtf8Safe(desc, 160);
              node.enabled = enabled;
              node.focused = focused;
              node.secure = false;
              node.valueSettable = valueSettable;
              node.valueKind = "none";
              PopulateSafeAxValuePreview(cur.el, role, &node);
              CGRect frame = CGRectZero;
              if (CopyAxWindowBounds(cur.el, &frame)) {
                node.hasFrame = true;
                node.x = frame.origin.x;
                node.y = frame.origin.y;
                node.width = frame.size.width;
                node.height = frame.size.height;
                node.relX = frame.origin.x - res.windowBounds.origin.x;
                node.relY = frame.origin.y - res.windowBounds.origin.y;
                const double cx = frame.origin.x + frame.size.width / 2.0;
                const double cy = frame.origin.y + frame.size.height / 2.0;
                const TargetPointVisibility pvis = EvaluateTargetPointVisibility(zOrderSnap, pid, res.windowId, cx, cy);
                node.visibleOnScreen = pvis.visibleOnScreen;
                node.visibilityReason = pvis.visibilityReason;
              }
              node.supportedActions = std::move(supportedActions);
              res.nodes.push_back(std::move(node));
            }

            if (cur.depth < maxDepth) {
              CFTypeRef rawChildren = nullptr;
              if (AXUIElementCopyAttributeValue(cur.el, kAXChildrenAttribute, &rawChildren) == kAXErrorSuccess &&
                  rawChildren && CFGetTypeID(rawChildren) == CFArrayGetTypeID()) {
                ScopedCFRef<CFArrayRef> childrenArr(static_cast<CFArrayRef>(rawChildren));
                const CFIndex childCount = CFArrayGetCount(childrenArr.ref);
                if (role == "AXWebArea" && childCount == 0) {
                  summary.sawEmptyWebArea = true;
                }
                const CFIndex boundedChildren = std::min<CFIndex>(childCount, 80);
                if (childCount > boundedChildren) res.truncated = true;
                for (CFIndex ci = 0; ci < boundedChildren; ++ci) {
                  CFTypeRef child = CFArrayGetValueAtIndex(childrenArr.ref, ci);
                  if (!child || CFGetTypeID(child) != AXUIElementGetTypeID()) continue;
                  std::vector<int32_t> childPath = cur.path;
                  childPath.push_back(static_cast<int32_t>(ci));
                  CFRetain(child);
                  queue.push_back({static_cast<AXUIElementRef>(child), std::move(childPath), cur.depth + 1});
                }
              } else {
                if (rawChildren) CFRelease(rawChildren);
                if (role == "AXWebArea") summary.sawEmptyWebArea = true;
              }
            }
          }

          while (!queue.empty()) {
            if (queue.front().el) CFRelease(queue.front().el);
            queue.pop_front();
          }

          res.directUiCapable = summary.hasActionableNonChrome;
          return summary;
        };

        WalkSummary summary = runBoundedWalk(deadlineMs);

        // Lazy Chromium / Electron AX tree wake-up (ONLY for already-verified non-sensitive apps):
        // When a window exposes ONLY system titlebar chrome (close/minimize/zoom) or an empty AXWebArea,
        // try AXManualAccessibility first (zero VoiceOver UI side effects on Electron/Chromium);
        // for known Chromium browsers (Chrome/Edge/Brave/Arc/Vivaldi/Opera) where AXManualAccessibility
        // is unsupported or leaves the tree empty, fall back to AXEnhancedUserInterface and re-walk within budget.
        if ((!summary.hasNonChromeContent || summary.sawEmptyWebArea) && (deadlineMs - NowMs()) >= 150) {
          ApplyAxRemainingTimeout(match.appEl.ref, deadlineMs);
          const AXError manualErr = AXUIElementSetAttributeValue(
              match.appEl.ref, CFSTR("AXManualAccessibility"), kCFBooleanTrue);
          bool activated = (manualErr == kAXErrorSuccess);
          if (activated) {
            res.axActivation = "manual_accessibility";
          }
          auto pollAfterActivation = [&](int maxTries) {
            for (int attempt = 0; attempt < maxTries && (deadlineMs - NowMs()) >= 80; ++attempt) {
              std::this_thread::sleep_for(std::chrono::milliseconds(80));
              if (NowMs() >= deadlineMs) break;
              summary = runBoundedWalk(deadlineMs);
              if (summary.hasNonChromeContent && !summary.sawEmptyWebArea) {
                break;
              }
            }
          };
          if (activated) {
            pollAfterActivation(2);
          }
          if ((!summary.hasNonChromeContent || summary.sawEmptyWebArea) &&
              IsKnownChromiumBrowserBundle(targetBundleId) &&
              !IsSensitiveMacosProcess(pid, targetBundleId, targetAppName) &&
              (deadlineMs - NowMs()) >= 150) {
            ApplyAxRemainingTimeout(match.appEl.ref, deadlineMs);
            const AXError enhErr = AXUIElementSetAttributeValue(
                match.appEl.ref, CFSTR("AXEnhancedUserInterface"), kCFBooleanTrue);
            if (enhErr == kAXErrorSuccess) {
              res.axActivation = "chromium_enhanced_ui";
              pollAfterActivation(3);
            }
          }
        }

        res.onlySystemWindowChrome = !summary.hasNonChromeContent;
        res.directUiCapable = summary.hasActionableNonChrome;
        res.ok = true;
        return res;
      },
      [](napi_env env, const InspectAxTreeResult& r) -> napi_value {
        if (!r.ok) {
          return MakeErrorResult(env, r.errorCode, r.error);
        }
        napi_value obj = MakeOkResult(env);
        SetPropInt32(env, obj, "pid", r.pid);
        SetPropInt64(env, obj, "window_id", r.windowId);
        SetPropString(env, obj, "window_title", r.windowTitle);
        SetPropString(env, obj, "window_identifier", r.windowIdentifier);
        SetPropBool(env, obj, "window_visible_on_screen", r.windowVisibleOnScreen);
        if (!r.windowVisibilityReason.empty()) {
          SetPropString(env, obj, "window_visibility_reason", r.windowVisibilityReason);
        }
        SetPropDouble(env, obj, "window_visible_edge_length_px", r.windowVisibleEdgeLengthPx);
        napi_set_named_property(env, obj, "window_visible_edge_segments", EdgeSegmentsToJsArray(env, r.windowVisibleEdgeSegments));
        napi_set_named_property(env, obj, "window_glow_edge_segments", EdgeSegmentsToJsArray(env, r.windowGlowEdgeSegments));
        napi_set_named_property(env, obj, "window_occluder_rects", RectVectorToJsArray(env, r.windowOccluderRects));
        SetPropBool(env, obj, "direct_ui_capable", r.directUiCapable);
        SetPropBool(env, obj, "only_system_window_chrome", r.onlySystemWindowChrome);
        SetPropString(env, obj, "ax_activation", r.axActivation);
        SetPropBool(env, obj, "truncated", r.truncated);
        SetPropInt32(env, obj, "secure_fields_redacted", r.secureFieldsRedacted);
        napi_value wb;
        napi_create_object(env, &wb);
        SetPropDouble(env, wb, "x", r.windowBounds.origin.x);
        SetPropDouble(env, wb, "y", r.windowBounds.origin.y);
        SetPropDouble(env, wb, "width", r.windowBounds.size.width);
        SetPropDouble(env, wb, "height", r.windowBounds.size.height);
        napi_set_named_property(env, obj, "window_bounds", wb);

        napi_value arr;
        napi_create_array_with_length(env, r.nodes.size(), &arr);
        for (size_t i = 0; i < r.nodes.size(); ++i) {
          const auto& n = r.nodes[i];
          napi_value item;
          napi_create_object(env, &item);
          napi_value pathArr;
          napi_create_array_with_length(env, n.path.size(), &pathArr);
          for (size_t pi = 0; pi < n.path.size(); ++pi) {
            napi_value pv;
            napi_create_int32(env, n.path[pi], &pv);
            napi_set_element(env, pathArr, static_cast<uint32_t>(pi), pv);
          }
          napi_set_named_property(env, item, "path", pathArr);
          SetPropInt32(env, item, "depth", n.depth);
          SetPropString(env, item, "role", n.role);
          if (!n.subrole.empty()) SetPropString(env, item, "subrole", n.subrole);
          if (!n.identifier.empty()) SetPropString(env, item, "identifier", n.identifier);
          if (!n.title.empty()) SetPropString(env, item, "title", n.title);
          if (!n.description.empty()) SetPropString(env, item, "description", n.description);
          SetPropBool(env, item, "enabled", n.enabled);
          SetPropBool(env, item, "focused", n.focused);
          SetPropBool(env, item, "secure", n.secure);
          SetPropBool(env, item, "value_settable", n.valueSettable);
          if (n.valueKind == "bool") {
            SetPropBool(env, item, "value", n.boolValue);
          } else if (n.valueKind == "number") {
            SetPropDouble(env, item, "value", n.numberValue);
          } else if (n.valueKind == "string") {
            SetPropString(env, item, "value", n.stringValue);
          }
          if (n.hasFrame) {
            napi_value f;
            napi_create_object(env, &f);
            SetPropDouble(env, f, "x", n.relX);
            SetPropDouble(env, f, "y", n.relY);
            SetPropDouble(env, f, "screen_x", n.x);
            SetPropDouble(env, f, "screen_y", n.y);
            SetPropDouble(env, f, "width", n.width);
            SetPropDouble(env, f, "height", n.height);
            SetPropBool(env, f, "visible_on_screen", n.visibleOnScreen);
            if (!n.visibilityReason.empty()) SetPropString(env, f, "visibility_reason", n.visibilityReason);
            napi_set_named_property(env, item, "frame", f);
          }
          napi_set_named_property(env, item, "supported_actions", MakeStringArray(env, n.supportedActions));
          napi_set_element(env, arr, static_cast<uint32_t>(i), item);
        }
        napi_set_named_property(env, obj, "nodes", arr);
        return obj;
      });
}

// ---- 4) performScopedAxAction (Generalized Independent Semantic Direct-UI Action) ----

struct ScopedAxActionArgs {
  std::string operationId;
  std::string targetKey;
  int32_t pid = 0;
  int64_t windowNumber = 0;
  std::string windowTitle;
  std::string windowIdentifier;
  std::vector<int32_t> elementPath;
  std::string expectedRole;
  std::string expectedSubrole;
  std::string elementIdentifier;
  std::string elementTitle;
  std::string action;  // press | set_checkbox | set_value | increment | decrement | confirm | cancel | scroll_to_visible
  bool hasTargetChecked = false;
  bool targetChecked = false;
  bool hasExpectedChecked = false;
  bool expectedChecked = false;
  bool hasStringValue = false;
  std::string stringValue;
  bool hasNumberValue = false;
  double numberValue = 0.0;
  bool hasExpectedValue = false;
  std::string expectedValue;
  int64_t deadlineMs = 0;
  uint64_t expectedEmergencySeq = 0;
  uint64_t baselineSignalSeq = 0;
  uint64_t baselineMonitorGen = 0;
  std::shared_ptr<ScopedDirectUiOpState> preRegisteredState;
};

struct ScopedAxActionResult {
  bool ok = false;
  std::string errorCode;
  std::string error;
  bool dispatched = false;
  bool hasChanged = false;
  bool changed = false;
  bool alreadyInTargetState = false;
  bool sideEffectPossible = false;
  bool retrySafe = true;
  std::string outcomeState;
  std::string dispatchErrorCode;
  std::string diagnosticStage;
  std::string diagnosticAxError;
  bool windowWasFrontmost = false;
  bool focusStolenByTarget = false;
  std::string action;
  std::string matchedRole;
  std::string matchedIdentifier;
  std::string matchedTitle;
  bool hasReadbackBool = false;
  bool readbackBool = false;
  bool hasReadbackNumber = false;
  double readbackNumber = 0.0;
  bool hasReadbackString = false;
  std::string readbackString;
  bool hasPointerObservation = false;
  bool ptrObservationValid = false;
  bool ptrWindowComplete = false;
  std::vector<std::string> ptrInvalidReasons;
  uint64_t ptrExternalMouseEvents = 0;
  uint64_t ptrOwnMouseEchoEvents = 0;
  uint64_t ptrControlEpochDelta = 0;
  double ptrNetCursorDisplacement = 0.0;
  bool hasWorkerTiming = false;
  uint64_t workerEnterNs = 0;
  uint64_t workerDispatchStartNs = 0;
  uint64_t workerDispatchEndNs = 0;
  uint64_t workerExitNs = 0;
  bool hasPointerAnchor = false;
  bool anchorVisibleOnScreen = false;
  std::string anchorVisibilityReason;
  double anchorScreenX = 0.0;
  double anchorScreenY = 0.0;
  double anchorWidth = 0.0;
  double anchorHeight = 0.0;
};

ScopedAxActionResult MakeScopedActionPreError(
    const std::string& code,
    const std::string& msg,
    const std::string& action,
    const std::string& diagStage = "",
    const std::string& diagAxErr = "") {
  ScopedAxActionResult r;
  r.ok = false;
  r.errorCode = code;
  r.error = msg;
  r.dispatched = false;
  r.hasChanged = true;
  r.changed = false;
  r.alreadyInTargetState = false;
  r.sideEffectPossible = false;
  r.retrySafe = true;
  r.outcomeState = "rejected_before_dispatch";
  r.diagnosticStage = diagStage;
  r.diagnosticAxError = diagAxErr;
  r.action = action;
  r.hasPointerObservation = true;
  r.ptrObservationValid = false;
  r.ptrWindowComplete = false;
  r.ptrInvalidReasons.push_back(MapCheckboxErrorCodeToPointerReason(code));
  return r;
}

bool IsAllowedScopedActionName(const std::string& action) {
  return action == "press" || action == "set_checkbox" || action == "set_value" ||
         action == "increment" || action == "decrement" || action == "confirm" ||
         action == "cancel" || action == "scroll_to_visible";
}

ScopedCFRef<AXUIElementRef> ResolveElementByPath(
    AXUIElementRef winEl,
    const std::vector<int32_t>& path,
    int64_t deadlineMs) {
  if (!winEl) return {};
  CFRetain(winEl);
  ScopedCFRef<AXUIElementRef> cur(winEl);
  for (int32_t idx : path) {
    if (idx < 0 || NowMs() >= deadlineMs) return {};
    ApplyAxRemainingTimeout(cur.ref, deadlineMs);
    CFTypeRef rawChildren = nullptr;
    if (AXUIElementCopyAttributeValue(cur.ref, kAXChildrenAttribute, &rawChildren) != kAXErrorSuccess ||
        !rawChildren || CFGetTypeID(rawChildren) != CFArrayGetTypeID()) {
      if (rawChildren) CFRelease(rawChildren);
      return {};
    }
    ScopedCFRef<CFArrayRef> childrenArr(static_cast<CFArrayRef>(rawChildren));
    if (idx >= CFArrayGetCount(childrenArr.ref)) {
      return {};
    }
    CFTypeRef child = CFArrayGetValueAtIndex(childrenArr.ref, idx);
    if (!child || CFGetTypeID(child) != AXUIElementGetTypeID()) {
      return {};
    }
    CFRetain(child);
    cur.reset(static_cast<AXUIElementRef>(child));
  }
  return cur;
}

ScopedAxActionResult RunScopedAxActionWorker(const ScopedAxActionArgs& op) {
  const uint64_t workerEnterNs = NowUptimeRawNs();
  const int64_t deadlineMs = op.deadlineMs;
  const uint64_t expectedEmergencySeq = op.expectedEmergencySeq;

  if (gGlobalEmergencySeq.load(std::memory_order_acquire) != expectedEmergencySeq) {
    return MakeScopedActionPreError("cancelled", "Scoped Direct-UI action cancelled by global stop prior to execution.", op.action);
  }
  if (NowMs() >= deadlineMs) {
    return MakeScopedActionPreError("operation_timeout", "Scoped Direct-UI action expired before execution.", op.action);
  }
  if (gCheckboxInFlight.load(std::memory_order_acquire)) {
    return MakeScopedActionPreError("control_busy", "Exclusive direct UI operation is in progress.", op.action);
  }
  {
    std::unique_lock<std::mutex> injectProbe(gInjectMutex, std::try_to_lock);
    if (!injectProbe.owns_lock() || gInjectionActive.load(std::memory_order_acquire)) {
      return MakeScopedActionPreError("control_busy", "Shared hardware input action is currently in progress.", op.action);
    }
  }
  if (gFaultListenerLost.load(std::memory_order_acquire) || !IsMonitorHealthyNow()) {
    return MakeScopedActionPreError("input_listener_unavailable", "macOS physical input monitor is unavailable.", op.action);
  }
  if (!AXIsProcessTrusted()) {
    return MakeScopedActionPreError("accessibility_denied", "macOS Accessibility permission is not granted.", op.action);
  }
  const SessionState preSess = QuerySessionState();
  if (!preSess.onConsole || preSess.screenLocked) {
    return MakeScopedActionPreError("session_locked", "macOS GUI session is locked.", op.action);
  }
  if (QuerySecureEventInputEnabled()) {
    return MakeScopedActionPreError("secure_input_active", "macOS Secure Event Input is active.", op.action);
  }
  if (op.pid == static_cast<int32_t>(getpid())) {
    return MakeScopedActionPreError(
        "self_process_ax_unsupported",
        "In-process macOS AX actions on FlopsDesktop's own window are disabled for Electron thread safety.",
        op.action);
  }
  if (IsSensitiveMacosProcess(op.pid, "", "")) {
    return MakeScopedActionPreError("sensitive_window_denied", "Refusing to act on a sensitive system or password-manager window.", op.action);
  }

  std::shared_ptr<ScopedDirectUiOpState> scopedState = op.preRegisteredState;
  if (!scopedState) {
    return MakeScopedActionPreError("cancelled", "Missing pre-registered scoped state.", op.action);
  }
  {
    std::lock_guard<std::mutex> slk(gScopedDirectUiMutex);
    if (gGlobalEmergencySeq.load(std::memory_order_acquire) != expectedEmergencySeq ||
        gCancelledScopedOpIds.count(op.operationId) > 0 ||
        scopedState->cancelRequested.load(std::memory_order_acquire) ||
        scopedState->phase.load(std::memory_order_acquire) == static_cast<int>(DirectDispatchPhase::AbortedBeforeDispatch)) {
      return MakeScopedActionPreError("cancelled", "Scoped Direct-UI action was cancelled before worker execution.", op.action);
    }
    gScopedActiveOpsCount.fetch_add(1, std::memory_order_acq_rel);
  }
  struct ScopedActionGuard {
    std::string opId;
    std::string targetKey;
    std::shared_ptr<ScopedDirectUiOpState> mine;
    ~ScopedActionGuard() {
      gScopedActiveOpsCount.fetch_sub(1, std::memory_order_acq_rel);
      std::lock_guard<std::mutex> slk(gScopedDirectUiMutex);
      auto it = gScopedDirectUiStates.find(opId);
      if (it != gScopedDirectUiStates.end() && it->second == mine) {
        gScopedDirectUiStates.erase(it);
      }
      gScopedActiveTargetKeys.erase(targetKey);
      for (auto wit = gScopedActiveRealWindows.begin(); wit != gScopedActiveRealWindows.end();) {
        if (wit->opId == opId) {
          if (wit->axWin) CFRelease(wit->axWin);
          wit = gScopedActiveRealWindows.erase(wit);
        } else {
          ++wit;
        }
      }
    }
  } guard{op.operationId, op.targetKey, scopedState};

  auto checkPreAbort = [&](ScopedAxActionResult* outErr) -> bool {
    if (gFaultListenerLost.load(std::memory_order_acquire) || !IsMonitorHealthyNow()) {
      *outErr = MakeScopedActionPreError("input_listener_unavailable", "macOS input monitor faulted before dispatch.", op.action);
      return true;
    }
    if (gGlobalEmergencySeq.load(std::memory_order_acquire) != expectedEmergencySeq ||
        scopedState->cancelRequested.load(std::memory_order_acquire) ||
        scopedState->phase.load(std::memory_order_acquire) == static_cast<int>(DirectDispatchPhase::AbortedBeforeDispatch)) {
      *outErr = MakeScopedActionPreError("cancelled", "Scoped Direct-UI action cancelled before dispatch.", op.action);
      return true;
    }
    const SessionState sess = QuerySessionState();
    if (!sess.onConsole || sess.screenLocked) {
      *outErr = MakeScopedActionPreError("session_locked", "macOS GUI session became locked before dispatch.", op.action);
      return true;
    }
    if (QuerySecureEventInputEnabled()) {
      *outErr = MakeScopedActionPreError("secure_input_active", "macOS Secure Event Input became active before dispatch.", op.action);
      return true;
    }
    if (NowMs() >= deadlineMs) {
      *outErr = MakeScopedActionPreError("operation_timeout", "Scoped Direct-UI action timed out before dispatch.", op.action);
      return true;
    }
    return false;
  };

  // 1. Resolve pinned window & register real-window mutex
  ResolvedAxWindowMatch winMatch = ResolveTargetAxWindowForPid(
      op.pid, op.windowNumber, op.windowIdentifier, op.windowTitle, deadlineMs);
  if (!winMatch.ok) {
    return MakeScopedActionPreError(winMatch.errorCode, winMatch.error, op.action);
  }
  {
    std::lock_guard<std::mutex> slk(gScopedDirectUiMutex);
    for (const auto& active : gScopedActiveRealWindows) {
      const bool sameWinId = (winMatch.resolvedWindowId > 0 && active.windowId > 0 && winMatch.resolvedWindowId == active.windowId);
      const bool sameAx = (active.axWin && CFEqual(active.axWin, winMatch.winEl.ref));
      if (sameWinId || sameAx) {
        return MakeScopedActionPreError(
            "target_window_conflict",
            "Resolved macOS AX window already has an active concurrent Direct-UI operation.",
            op.action);
      }
    }
    CFRetain(winMatch.winEl.ref);
    gScopedActiveRealWindows.push_back({op.operationId, winMatch.winEl.ref, winMatch.resolvedWindowId});
  }

  ScopedAxActionResult abortRes;
  if (checkPreAbort(&abortRes)) return abortRes;

  // 2. Resolve target element by structural path & verify anchor attributes
  ScopedCFRef<AXUIElementRef> el = ResolveElementByPath(winMatch.winEl.ref, op.elementPath, deadlineMs);
  if (!el) {
    if (NowMs() >= deadlineMs) {
      return MakeScopedActionPreError(
          "operation_timeout",
          "Timed out resolving target AX element path before dispatch.",
          op.action);
    }
    return MakeScopedActionPreError(
        "element_stale_or_mismatch",
        "Target element path no longer resolves in the bound window; re-observe the window.",
        op.action);
  }
  if (checkPreAbort(&abortRes)) return abortRes;
  ApplyAxRemainingTimeoutBounded(el.ref, deadlineMs, 0.5f);

  std::string actualRole;
  std::string actualSubrole;
  std::string actualRoleDesc;
  std::string actualIdent;
  std::string actualTitle;
  CopyAxStringAttr(el.ref, kAXRoleAttribute, &actualRole);
  CopyAxStringAttr(el.ref, kAXSubroleAttribute, &actualSubrole);
  CopyAxStringAttr(el.ref, kAXRoleDescriptionAttribute, &actualRoleDesc);
  CopyAxStringAttr(el.ref, kAXIdentifierAttribute, &actualIdent);
  CopyAxStringAttr(el.ref, kAXTitleAttribute, &actualTitle);

  if (IsSensitiveAxElement(actualRole, actualSubrole, actualRoleDesc)) {
    return MakeScopedActionPreError(
        "secure_field_denied",
        "Refusing Direct-UI action on a secure/password AX field.",
        op.action);
  }
  if (!op.expectedRole.empty() && actualRole != op.expectedRole) {
    return MakeScopedActionPreError(
        "element_stale_or_mismatch",
        "Target element role changed since observation; re-observe the window.",
        op.action);
  }
  if (!op.expectedSubrole.empty() && actualSubrole != op.expectedSubrole) {
    return MakeScopedActionPreError(
        "element_stale_or_mismatch",
        "Target element subrole changed since observation; re-observe the window.",
        op.action);
  }
  if (!op.elementIdentifier.empty() && actualIdent != op.elementIdentifier) {
    return MakeScopedActionPreError(
        "element_stale_or_mismatch",
        "Target element identifier changed since observation; re-observe the window.",
        op.action);
  }
  if (!op.elementTitle.empty() && actualTitle != op.elementTitle) {
    return MakeScopedActionPreError(
        "element_stale_or_mismatch",
        "Target element title changed since observation; re-observe the window.",
        op.action);
  }

  bool enabled = true;
  if (CopyAxBoolAttr(el.ref, kAXEnabledAttribute, &enabled) && !enabled && op.action != "scroll_to_visible") {
    return MakeScopedActionPreError("target_disabled", "Target AX element is disabled.", op.action);
  }

  // 3. Validate action support & pre-state BEFORE touching dispatch
  const std::vector<std::string> actions = CopyAxActionNamesVec(el.ref);
  bool preChecked = false;
  if (op.action == "set_checkbox") {
    if (!(actualRole == "AXCheckBox" || actualSubrole == "AXSwitch" || actualSubrole == "AXToggle") ||
        !HasAxActionName(actions, "AXPress")) {
      return MakeScopedActionPreError(
          "independent_action_unsupported",
          "Target element does not support independent AX checkbox toggle; refusing real-mouse fallback.",
          op.action);
    }
    bool unsup = false;
    if (!CopyAxCheckboxValue(el.ref, &preChecked, &unsup)) {
      return MakeScopedActionPreError(
          unsup ? "unsupported_state" : "state_unreadable",
          "Target checkbox value is unreadable or indeterminate.",
          op.action);
    }
    if (op.hasExpectedChecked && preChecked != op.expectedChecked) {
      return MakeScopedActionPreError(
          "state_mismatch",
          "Checkbox current state no longer matches expected_checked; re-observe first.",
          op.action);
    }
    if (preChecked == op.targetChecked) {
      ScopedAxActionResult noop;
      noop.ok = true;
      noop.dispatched = false;
      noop.hasChanged = true;
      noop.changed = false;
      noop.alreadyInTargetState = true;
      noop.sideEffectPossible = false;
      noop.retrySafe = true;
      noop.outcomeState = "already_in_target_state";
      noop.action = op.action;
      noop.matchedRole = actualRole;
      noop.matchedIdentifier = actualIdent;
      noop.matchedTitle = actualTitle;
      noop.hasReadbackBool = true;
      noop.readbackBool = preChecked;
      noop.hasPointerObservation = true;
      noop.ptrObservationValid = false;
      noop.ptrWindowComplete = false;
      noop.ptrInvalidReasons.push_back("window_incomplete");
      return noop;
    }
  } else if (op.action == "set_value") {
    Boolean settable = false;
    if (!IsAxValueSettableRole(actualRole) ||
        AXUIElementIsAttributeSettable(el.ref, kAXValueAttribute, &settable) != kAXErrorSuccess ||
        !settable) {
      return MakeScopedActionPreError(
          "independent_action_unsupported",
          "Target element does not allow independent AXValue setting; refusing real-mouse fallback.",
          op.action);
    }
    if (op.hasExpectedValue) {
      std::string curVal;
      if (!CopyAxStringAttr(el.ref, kAXValueAttribute, &curVal) || curVal != op.expectedValue) {
        return MakeScopedActionPreError(
            "state_mismatch",
            "Target element current value does not match expected_value; re-observe first.",
            op.action);
      }
    }
  } else {
    const char* axAct = nullptr;
    if (op.action == "press") axAct = "AXPress";
    else if (op.action == "increment") axAct = "AXIncrement";
    else if (op.action == "decrement") axAct = "AXDecrement";
    else if (op.action == "confirm") axAct = "AXConfirm";
    else if (op.action == "cancel") axAct = "AXCancel";
    else if (op.action == "scroll_to_visible") axAct = "AXScrollToVisible";
    if (!axAct || !HasAxActionName(actions, axAct)) {
      return MakeScopedActionPreError(
          "independent_action_unsupported",
          "Target element does not support independent AX action '" + op.action + "'; refusing real-mouse fallback.",
          op.action);
    }
  }

  if (checkPreAbort(&abortRes)) return abortRes;

  // 4. Verify unconsumed critical takeover signals (real physical input ONLY; passive focus/viewing is NOT takeover)
  const ScopedSignalCheckOutcome sigCheck = CheckUnconsumedTakeoverSignalsForScopedOp(
      op.pid, winMatch.resolvedWindowId, op.baselineSignalSeq, op.baselineMonitorGen, false);
  if (!sigCheck.ok) {
    return MakeScopedActionPreError(sigCheck.errorCode, sigCheck.error, op.action, sigCheck.diagStage, sigCheck.diagAxError);
  }

  // Observational pre-dispatch focus snapshot: used ONLY to report windowWasFrontmost & honest focusStolenByTarget.
  // Simply viewing this window or target self-activation from a prior AXPress must NOT trigger human_window_priority.
  const ThreadSafeFocusedWindowInfo fgInfo = QueryFocusedWindowThreadSafe(
      std::min<int64_t>(deadlineMs, NowMs() + 120), winMatch.appEl.ref, op.pid, winMatch.winEl.ref);
  bool windowWasFrontmost = false;
  if (fgInfo.valid && fgInfo.pid == op.pid) {
    const bool provablyDifferent =
        (fgInfo.focusedWin && !CFEqual(fgInfo.focusedWin.ref, winMatch.winEl.ref)) ||
        (winMatch.resolvedWindowId > 0 && fgInfo.windowId > 0 && winMatch.resolvedWindowId != fgInfo.windowId);
    windowWasFrontmost = !provablyDifferent;
  }

  // Re-check takeover signals immediately before atomic commit (close pre-dispatch race window!)
  const ScopedSignalCheckOutcome finalSigCheck = CheckUnconsumedTakeoverSignalsForScopedOp(
      op.pid, winMatch.resolvedWindowId, sigCheck.checkedSeq, op.baselineMonitorGen, false);
  if (!finalSigCheck.ok) {
    return MakeScopedActionPreError(finalSigCheck.errorCode, finalSigCheck.error, op.action, finalSigCheck.diagStage, finalSigCheck.diagAxError);
  }

  if (checkPreAbort(&abortRes)) return abortRes;

  // Read live element bounds & on-screen z-order visibility right before dispatch (handles moved/occluded/minimized windows!)
  bool liveAnchorOk = false;
  bool liveAnchorVisible = false;
  std::string liveAnchorReason = "bounds_unavailable";
  double liveAnchorX = 0.0;
  double liveAnchorY = 0.0;
  double liveAnchorW = 0.0;
  double liveAnchorH = 0.0;
  {
    CGRect elRect = CGRectZero;
    ApplyAxRemainingTimeoutBounded(el.ref, deadlineMs, 0.25f);
    if (CopyAxWindowBounds(el.ref, &elRect) && elRect.size.width > 0.0 && elRect.size.height > 0.0) {
      liveAnchorOk = true;
      liveAnchorX = elRect.origin.x + elRect.size.width / 2.0;
      liveAnchorY = elRect.origin.y + elRect.size.height / 2.0;
      liveAnchorW = elRect.size.width;
      liveAnchorH = elRect.size.height;
      const auto zSnap = SnapshotOnScreenLayer0Windows();
      const TargetPointVisibility vis = EvaluateTargetPointVisibility(
          zSnap, op.pid, winMatch.resolvedWindowId, liveAnchorX, liveAnchorY);
      liveAnchorVisible = vis.visibleOnScreen;
      liveAnchorReason = vis.visibilityReason;
    }
  }

  // Re-verify pre-dispatch deadline/cancel AFTER live anchor bounds query so expired or near-zero budget
  // fails cleanly with operation_timeout (dispatched=false, retry_safe=true) instead of dispatching with ~0ms left!
  if (checkPreAbort(&abortRes)) return abortRes;
  if ((deadlineMs - NowMs()) <= 50) {
    return MakeScopedActionPreError(
        "operation_timeout",
        "Insufficient remaining time budget before AX dispatch.",
        op.action);
  }

  // 5. Atomic PreDispatch -> Dispatched commit
  {
    int expectedPhase = static_cast<int>(DirectDispatchPhase::PreDispatch);
    if (!scopedState->phase.compare_exchange_strong(
            expectedPhase, static_cast<int>(DirectDispatchPhase::Dispatched), std::memory_order_acq_rel)) {
      return MakeScopedActionPreError("cancelled", "Scoped Direct-UI action cancelled at dispatch boundary.", op.action);
    }
  }

  // Pointer observation pre-snapshot
  const bool obsPreAxTrusted = AXIsProcessTrusted();
  const bool obsPreFault = gFaultListenerLost.load(std::memory_order_acquire);
  const bool obsPreHealthy = IsMonitorHealthyNow();
  const uint64_t obsPreMonSeq = gMonitorLifecycleSeq.load(std::memory_order_acquire);
  const uint64_t obsPreExt = gExternalMouseEventCount.load(std::memory_order_acquire);
  const uint64_t obsPreOwn = gMouseOwnEchoCount.load(std::memory_order_acquire);
  const uint64_t obsPreEpoch = gControlEpoch.load(std::memory_order_acquire);
  double obsPreX = 0.0, obsPreY = 0.0;
  const bool obsPreCursorOk = TrySampleCursorLocationDirect(&obsPreX, &obsPreY);

  // 6. Single AX dispatch (NEVER retried, NEVER CGEvent fallback!)
  // Honor remaining budget up to 4.5s so slow Chromium/Electron/AppKit actions return exact AXError BEFORE JS watchdog fires.
  ApplyAxRemainingTimeoutBounded(el.ref, deadlineMs, 4.5f);
  const uint64_t dispatchStartNs = NowUptimeRawNs();
  AXError actErr = kAXErrorFailure;
  if (op.action == "set_value") {
    if (op.hasNumberValue) {
      CFNumberRef numRef = CFNumberCreate(kCFAllocatorDefault, kCFNumberDoubleType, &op.numberValue);
      if (numRef) {
        actErr = AXUIElementSetAttributeValue(el.ref, kAXValueAttribute, numRef);
        CFRelease(numRef);
      }
    } else {
      CFStringRef strRef = CFStringCreateWithCString(kCFAllocatorDefault, op.stringValue.c_str(), kCFStringEncodingUTF8);
      if (strRef) {
        actErr = AXUIElementSetAttributeValue(el.ref, kAXValueAttribute, strRef);
        CFRelease(strRef);
      }
    }
  } else {
    CFStringRef axAction = kAXPressAction;
    if (op.action == "increment") axAction = kAXIncrementAction;
    else if (op.action == "decrement") axAction = kAXDecrementAction;
    else if (op.action == "confirm") axAction = kAXConfirmAction;
    else if (op.action == "cancel") axAction = kAXCancelAction;
    else if (op.action == "scroll_to_visible") axAction = CFSTR("AXScrollToVisible");
    actErr = AXUIElementPerformAction(el.ref, axAction);
  }
  const uint64_t dispatchEndNs = NowUptimeRawNs();

  // 7. Bounded post-dispatch readback
  ScopedAxActionResult r;
  r.dispatched = true;
  r.sideEffectPossible = true;
  r.retrySafe = false;
  r.action = op.action;
  r.matchedRole = actualRole;
  r.matchedIdentifier = actualIdent;
  r.matchedTitle = actualTitle;
  r.hasWorkerTiming = true;
  r.workerEnterNs = workerEnterNs;
  r.workerDispatchStartNs = dispatchStartNs;
  r.workerDispatchEndNs = dispatchEndNs;
  r.hasPointerAnchor = true;
  r.anchorVisibleOnScreen = liveAnchorOk && liveAnchorVisible;
  r.anchorVisibilityReason = liveAnchorReason;
  r.anchorScreenX = liveAnchorX;
  r.anchorScreenY = liveAnchorY;
  r.anchorWidth = liveAnchorW;
  r.anchorHeight = liveAnchorH;
  if (actErr != kAXErrorSuccess) {
    r.dispatchErrorCode = AxErrorToString(actErr);
  }

  const int64_t readbackEndMs = std::min<int64_t>(deadlineMs, NowMs() + 250);
  if (op.action == "set_checkbox") {
    bool readOk = false;
    bool readChecked = false;
    bool readUnsup = false;
    while (true) {
      if (scopedState->cancelRequested.load(std::memory_order_acquire) ||
          gGlobalEmergencySeq.load(std::memory_order_acquire) != expectedEmergencySeq) {
        break;
      }
      ApplyAxRemainingTimeout(el.ref, std::max<int64_t>(deadlineMs, NowMs() + 200));
      if (CopyAxCheckboxValue(el.ref, &readChecked, &readUnsup)) {
        readOk = true;
        if (readChecked == op.targetChecked) break;
      } else if (readUnsup) {
        break;
      }
      if (NowMs() >= readbackEndMs) break;
      std::this_thread::sleep_for(std::chrono::milliseconds(25));
    }
    if (readOk) {
      r.hasReadbackBool = true;
      r.readbackBool = readChecked;
      r.hasChanged = true;
      r.changed = (readChecked != preChecked);
      if (actErr == kAXErrorSuccess && readChecked == op.targetChecked) {
        r.ok = true;
        r.outcomeState = "verified";
      } else if (actErr != kAXErrorSuccess && readChecked == op.targetChecked) {
        r.ok = false;
        r.errorCode = "dispatch_error_effect_observed";
        r.error = "AXPress returned " + AxErrorToString(actErr) + " but readback matched target; do not retry blindly.";
        r.outcomeState = "dispatch_error_effect_observed";
      } else {
        r.ok = false;
        r.errorCode = actErr == kAXErrorSuccess ? "post_state_mismatch" : "dispatch_failed";
        r.error = "Post-dispatch checkbox readback did not match target; do not retry blindly.";
        r.outcomeState = actErr == kAXErrorSuccess ? "post_state_mismatch" : "dispatch_failed_readback_unchanged";
      }
    } else {
      r.ok = false;
      r.errorCode = "outcome_unknown";
      r.error = "Checkbox action was dispatched but post-state could not be confirmed; do not retry blindly.";
      r.outcomeState = "unknown";
    }
  } else if (op.action == "set_value") {
    bool verified = false;
    while (true) {
      if (scopedState->cancelRequested.load(std::memory_order_acquire) ||
          gGlobalEmergencySeq.load(std::memory_order_acquire) != expectedEmergencySeq) {
        break;
      }
      ApplyAxRemainingTimeout(el.ref, std::max<int64_t>(deadlineMs, NowMs() + 200));
      if (op.hasNumberValue) {
        CFTypeRef rawV = nullptr;
        if (AXUIElementCopyAttributeValue(el.ref, kAXValueAttribute, &rawV) == kAXErrorSuccess && rawV) {
          ScopedCFRef<CFTypeRef> vg(rawV);
          double dv = 0.0;
          if (CFGetTypeID(rawV) == CFNumberGetTypeID() &&
              CFNumberGetValue(static_cast<CFNumberRef>(rawV), kCFNumberDoubleType, &dv) && std::isfinite(dv)) {
            r.hasReadbackNumber = true;
            r.readbackNumber = dv;
            if (std::fabs(dv - op.numberValue) <= 1e-3) {
              verified = true;
              break;
            }
          }
        }
      } else {
        std::string curVal;
        if (CopyAxStringAttr(el.ref, kAXValueAttribute, &curVal)) {
          r.hasReadbackString = true;
          r.readbackString = TruncateUtf8Safe(curVal, 160);
          if (curVal == op.stringValue) {
            verified = true;
            break;
          }
        }
      }
      if (NowMs() >= readbackEndMs) break;
      std::this_thread::sleep_for(std::chrono::milliseconds(25));
    }
    if (actErr == kAXErrorSuccess && verified) {
      r.ok = true;
      r.hasChanged = true;
      r.changed = true;
      r.outcomeState = "verified";
    } else if (actErr != kAXErrorSuccess && verified) {
      r.ok = false;
      r.errorCode = "dispatch_error_effect_observed";
      r.error = "AXSetAttributeValue returned " + AxErrorToString(actErr) + " but value changed; do not retry blindly.";
      r.outcomeState = "dispatch_error_effect_observed";
    } else if (r.hasReadbackString || r.hasReadbackNumber) {
      r.ok = false;
      r.errorCode = actErr == kAXErrorSuccess ? "post_state_mismatch" : "dispatch_failed";
      r.error = "AX value readback did not match requested value; do not retry blindly.";
      r.outcomeState = actErr == kAXErrorSuccess ? "post_state_mismatch" : "dispatch_failed_readback_unchanged";
    } else {
      r.ok = false;
      r.errorCode = "outcome_unknown";
      r.error = "AX value set was dispatched but readback could not confirm result; do not retry blindly.";
      r.outcomeState = "unknown";
    }
  } else {
    // press / increment / decrement / confirm / cancel / scroll_to_visible
    if (actErr == kAXErrorSuccess) {
      r.ok = true;
      r.hasChanged = true;
      r.changed = true;
      r.outcomeState = "dispatched_ok";
      // Best-effort non-secure value readback ONLY when sufficient budget remains, with a tight 120ms cap
      // so a post-tab-switch Chromium AX rebuild can NEVER stall an already-succeeded AXPress into a timeout!
      const bool needsValueReadback = (op.action == "increment" || op.action == "decrement");
      const int64_t remAfterPressMs = deadlineMs - NowMs();
      if (remAfterPressMs > (needsValueReadback ? 80 : 150) &&
          !scopedState->cancelRequested.load(std::memory_order_acquire) &&
          gGlobalEmergencySeq.load(std::memory_order_acquire) == expectedEmergencySeq) {
        AXUIElementSetMessagingTimeout(el.ref, needsValueReadback ? 0.20f : 0.12f);
        CFTypeRef rawV = nullptr;
        if (AXUIElementCopyAttributeValue(el.ref, kAXValueAttribute, &rawV) == kAXErrorSuccess && rawV) {
          ScopedCFRef<CFTypeRef> vg(rawV);
          if (CFGetTypeID(rawV) == CFBooleanGetTypeID()) {
            r.hasReadbackBool = true;
            r.readbackBool = CFBooleanGetValue(static_cast<CFBooleanRef>(rawV)) ? true : false;
          } else if (CFGetTypeID(rawV) == CFNumberGetTypeID()) {
            double dv = 0.0;
            if (CFNumberGetValue(static_cast<CFNumberRef>(rawV), kCFNumberDoubleType, &dv) && std::isfinite(dv)) {
              r.hasReadbackNumber = true;
              r.readbackNumber = dv;
            }
          } else if (CFGetTypeID(rawV) == CFStringGetTypeID()) {
            r.hasReadbackString = true;
            r.readbackString = TruncateUtf8Safe(CFStringToUtf8(static_cast<CFStringRef>(rawV)), 160);
          }
        }
      }
    } else {
      r.ok = false;
      r.errorCode = "outcome_unknown";
      r.error = "AX action '" + op.action + "' returned " + AxErrorToString(actErr) + "; side effects cannot be ruled out, do not retry blindly.";
      r.outcomeState = "unknown";
    }
  }

  // Honest post-dispatch focus check: AX actions (e.g., AXPress opening a menu/sheet) can cause the target
  // app to self-activate even though we never activated it. Report focusStolenByTarget honestly without
  // misclassifying the resulting frontmost window as human takeover.
  r.windowWasFrontmost = windowWasFrontmost;
  if (!windowWasFrontmost && fgInfo.valid && fgInfo.pid > 0 && fgInfo.pid != op.pid &&
      (deadlineMs - NowMs()) > 20 &&
      !scopedState->cancelRequested.load(std::memory_order_acquire) &&
      gGlobalEmergencySeq.load(std::memory_order_acquire) == expectedEmergencySeq) {
    if (r.ok && (deadlineMs - NowMs()) > 40) {
      usleep(15000);
    }
    const int64_t fgCheckDeadline = std::min(deadlineMs, NowMs() + 120);
    const ThreadSafeFocusedWindowInfo postFg = QueryFocusedWindowThreadSafe(
        fgCheckDeadline, winMatch.appEl.ref, op.pid, winMatch.winEl.ref);
    if (postFg.valid && postFg.pid == op.pid) {
      r.focusStolenByTarget = true;
    }
  }

  // Pointer observation post-snapshot
  const bool obsPostAxTrusted = AXIsProcessTrusted();
  const bool obsPostFault = gFaultListenerLost.load(std::memory_order_acquire);
  const bool obsPostHealthy = IsMonitorHealthyNow();
  const uint64_t obsPostMonSeq = gMonitorLifecycleSeq.load(std::memory_order_acquire);
  const uint64_t obsPostExt = gExternalMouseEventCount.load(std::memory_order_acquire);
  const uint64_t obsPostOwn = gMouseOwnEchoCount.load(std::memory_order_acquire);
  const uint64_t obsPostEpoch = gControlEpoch.load(std::memory_order_acquire);
  double obsPostX = 0.0, obsPostY = 0.0;
  const bool obsPostCursorOk = TrySampleCursorLocationDirect(&obsPostX, &obsPostY);
  const bool obsCancelled = (gGlobalEmergencySeq.load(std::memory_order_acquire) != expectedEmergencySeq ||
                             scopedState->cancelRequested.load(std::memory_order_acquire));

  std::vector<std::string> reasons;
  if (!obsPreAxTrusted || !obsPostAxTrusted) PushUniqueReason(&reasons, "permission_missing");
  if (obsPreFault || obsPostFault) PushUniqueReason(&reasons, "listener_faulted");
  if (!obsPreHealthy || !obsPostHealthy) PushUniqueReason(&reasons, "listener_unhealthy");
  if (obsPreMonSeq != obsPostMonSeq) PushUniqueReason(&reasons, "listener_interrupted_or_recovered");
  if (obsCancelled) PushUniqueReason(&reasons, "cancelled");
  if (!obsPreCursorOk) PushUniqueReason(&reasons, "pre_sample_unavailable");
  if (!obsPostCursorOk) PushUniqueReason(&reasons, "post_sample_unavailable");
  if (obsPostExt < obsPreExt || obsPostOwn < obsPreOwn || obsPostEpoch < obsPreEpoch) {
    PushUniqueReason(&reasons, "window_incomplete");
  }
  const double netDisp = (obsPreCursorOk && obsPostCursorOk) ? std::hypot(obsPostX - obsPreX, obsPostY - obsPreY) : -1.0;
  if (obsPreCursorOk && obsPostCursorOk && (!std::isfinite(netDisp) || netDisp < 0.0)) {
    PushUniqueReason(&reasons, "malformed_observation");
  }
  r.hasPointerObservation = true;
  if (reasons.empty()) {
    r.ptrObservationValid = true;
    r.ptrWindowComplete = true;
    r.ptrExternalMouseEvents = obsPostExt - obsPreExt;
    r.ptrOwnMouseEchoEvents = obsPostOwn - obsPreOwn;
    r.ptrControlEpochDelta = obsPostEpoch - obsPreEpoch;
    r.ptrNetCursorDisplacement = netDisp;
  } else {
    r.ptrObservationValid = false;
    r.ptrWindowComplete = false;
    r.ptrInvalidReasons = std::move(reasons);
  }
  r.workerExitNs = NowUptimeRawNs();
  return r;
}

napi_value ScopedAxActionResultToJs(napi_env env, const ScopedAxActionResult& r) {
  napi_value obj = r.ok ? MakeOkResult(env) : MakeErrorResult(env, r.errorCode, r.error);
  SetPropBool(env, obj, "dispatched", r.dispatched);
  if (r.hasChanged) {
    SetPropBool(env, obj, "changed", r.changed);
  } else {
    napi_value nullVal;
    napi_get_null(env, &nullVal);
    napi_set_named_property(env, obj, "changed", nullVal);
  }
  SetPropBool(env, obj, "alreadyInTargetState", r.alreadyInTargetState);
  SetPropBool(env, obj, "sideEffectPossible", r.sideEffectPossible);
  SetPropBool(env, obj, "retrySafe", r.retrySafe);
  if (!r.outcomeState.empty()) SetPropString(env, obj, "outcomeState", r.outcomeState);
  if (!r.dispatchErrorCode.empty()) SetPropString(env, obj, "dispatchErrorCode", r.dispatchErrorCode);
  if (!r.diagnosticStage.empty()) SetPropString(env, obj, "diagnosticStage", r.diagnosticStage);
  if (!r.diagnosticAxError.empty()) SetPropString(env, obj, "diagnosticAxError", r.diagnosticAxError);
  SetPropBool(env, obj, "windowWasFrontmost", r.windowWasFrontmost);
  SetPropBool(env, obj, "focusStolenByTarget", r.focusStolenByTarget);
  if (!r.action.empty()) SetPropString(env, obj, "action", r.action);
  if (r.hasReadbackBool) SetPropBool(env, obj, "actualChecked", r.readbackBool);
  if (r.hasReadbackNumber) SetPropDouble(env, obj, "actualValue", r.readbackNumber);
  else if (r.hasReadbackString) SetPropString(env, obj, "actualValue", r.readbackString);
  else if (r.hasReadbackBool) SetPropBool(env, obj, "actualValue", r.readbackBool);

  if (!r.matchedRole.empty()) {
    napi_value m;
    napi_create_object(env, &m);
    SetPropString(env, m, "role", r.matchedRole);
    SetPropString(env, m, "elementIdentifier", r.matchedIdentifier);
    SetPropString(env, m, "elementTitle", r.matchedTitle);
    napi_set_named_property(env, obj, "matchedTarget", m);
  }

  napi_value po;
  napi_create_object(env, &po);
  SetPropInt32(env, po, "version", 1);
  SetPropBool(env, po, "observationValid", r.ptrObservationValid);
  SetPropBool(env, po, "windowComplete", r.ptrWindowComplete);
  napi_set_named_property(env, po, "invalidReasons", MakeStringArray(env, r.ptrInvalidReasons));
  if (r.ptrObservationValid) {
    SetPropInt64(env, po, "observedExternalMouseEvents", static_cast<int64_t>(r.ptrExternalMouseEvents));
    SetPropInt64(env, po, "observedOwnMouseEchoEvents", static_cast<int64_t>(r.ptrOwnMouseEchoEvents));
    SetPropInt64(env, po, "controlEpochDelta", static_cast<int64_t>(r.ptrControlEpochDelta));
    SetPropDouble(env, po, "netCursorDisplacement", r.ptrNetCursorDisplacement);
  } else {
    napi_value nullVal;
    napi_get_null(env, &nullVal);
    napi_set_named_property(env, po, "observedExternalMouseEvents", nullVal);
    napi_set_named_property(env, po, "observedOwnMouseEchoEvents", nullVal);
    napi_set_named_property(env, po, "controlEpochDelta", nullVal);
    napi_set_named_property(env, po, "netCursorDisplacement", nullVal);
  }
  napi_set_named_property(env, obj, "pointerObservation", po);

  if (r.hasWorkerTiming && r.workerEnterNs > 0 && r.workerExitNs >= r.workerEnterNs) {
    napi_value wt;
    napi_create_object(env, &wt);
    SetPropString(env, wt, "clockSource", "darwin_clock_uptime_raw_ns");
    SetPropString(env, wt, "enterNs", std::to_string(r.workerEnterNs));
    SetPropString(env, wt, "exitNs", std::to_string(r.workerExitNs));
    if (r.workerDispatchStartNs > 0) {
      SetPropString(env, wt, "dispatchStartNs", std::to_string(r.workerDispatchStartNs));
    }
    if (r.workerDispatchEndNs > 0) {
      SetPropString(env, wt, "dispatchEndNs", std::to_string(r.workerDispatchEndNs));
    }
    napi_set_named_property(env, obj, "workerTiming", wt);
  }
  if (r.hasPointerAnchor) {
    napi_value pa;
    napi_create_object(env, &pa);
    SetPropBool(env, pa, "visibleOnScreen", r.anchorVisibleOnScreen);
    SetPropString(env, pa, "visibilityReason", r.anchorVisibilityReason);
    if (r.anchorVisibleOnScreen) {
      SetPropDouble(env, pa, "screenX", r.anchorScreenX);
      SetPropDouble(env, pa, "screenY", r.anchorScreenY);
      SetPropDouble(env, pa, "width", r.anchorWidth);
      SetPropDouble(env, pa, "height", r.anchorHeight);
    }
    napi_set_named_property(env, obj, "pointerAnchor", pa);
  }
  return obj;
}

napi_value PerformScopedAxActionApi(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 1) {
    return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "performScopedAxAction requires an options object."));
  }
  napi_valuetype vt = napi_undefined;
  napi_typeof(env, argv[0], &vt);
  if (vt != napi_object) {
    return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "performScopedAxAction argument must be an object."));
  }

  ScopedAxActionArgs op;
  napi_value pidVal = nullptr;
  if (napi_get_named_property(env, argv[0], "pid", &pidVal) != napi_ok ||
      napi_get_value_int32(env, pidVal, &op.pid) != napi_ok || op.pid <= 0) {
    return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "performScopedAxAction requires positive integer pid."));
  }
  if (op.pid == static_cast<int32_t>(getpid())) {
    return ResolvedPromise(
        env,
        MakeCheckboxSyncPreError(
            env,
            "self_process_ax_unsupported",
            "In-process macOS AX actions on FlopsDesktop's own window are disabled for Electron thread safety."));
  }
  if (!ReadJsOptionalStringProp(env, argv[0], "operationId", &op.operationId) ||
      !ReadJsOptionalStringProp(env, argv[0], "targetKey", &op.targetKey) ||
      !ReadJsOptionalStringProp(env, argv[0], "windowTitle", &op.windowTitle) ||
      !ReadJsOptionalStringProp(env, argv[0], "windowIdentifier", &op.windowIdentifier) ||
      !ReadJsOptionalStringProp(env, argv[0], "expectedRole", &op.expectedRole) ||
      !ReadJsOptionalStringProp(env, argv[0], "expectedSubrole", &op.expectedSubrole) ||
      !ReadJsOptionalStringProp(env, argv[0], "elementIdentifier", &op.elementIdentifier) ||
      !ReadJsOptionalStringProp(env, argv[0], "elementTitle", &op.elementTitle) ||
      !ReadJsOptionalStringProp(env, argv[0], "action", &op.action)) {
    return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "Invalid string arguments for performScopedAxAction."));
  }
  if (op.operationId.empty() || op.targetKey.empty() || !IsAllowedScopedActionName(op.action)) {
    return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "Invalid operationId, targetKey, or unsupported action name."));
  }

  napi_value winNumVal = nullptr;
  if (napi_get_named_property(env, argv[0], "windowNumber", &winNumVal) == napi_ok && winNumVal) {
    int64_t parsedWin = 0;
    if (napi_get_value_int64(env, winNumVal, &parsedWin) == napi_ok && parsedWin > 0) {
      op.windowNumber = parsedWin;
    }
  }
  if (op.windowNumber <= 0 && op.windowTitle.empty() && op.windowIdentifier.empty()) {
    return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "missing_target_identity", "performScopedAxAction requires windowNumber, windowIdentifier, or windowTitle."));
  }

  napi_value pathVal = nullptr;
  bool isPathArr = false;
  if (napi_get_named_property(env, argv[0], "elementPath", &pathVal) != napi_ok ||
      napi_is_array(env, pathVal, &isPathArr) != napi_ok || !isPathArr) {
    return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "performScopedAxAction requires elementPath integer array."));
  }
  uint32_t pathLen = 0;
  napi_get_array_length(env, pathVal, &pathLen);
  if (pathLen > 16) {
    return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "elementPath exceeds maximum depth."));
  }
  for (uint32_t i = 0; i < pathLen; ++i) {
    napi_value item = nullptr;
    int32_t idx = -1;
    if (napi_get_element(env, pathVal, i, &item) != napi_ok ||
        napi_get_value_int32(env, item, &idx) != napi_ok || idx < 0) {
      return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "elementPath entries must be non-negative integers."));
    }
    op.elementPath.push_back(idx);
  }

  if (op.action == "set_checkbox") {
    if (!ReadJsRequiredBoolProp(env, argv[0], "targetChecked", &op.targetChecked)) {
      return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "set_checkbox requires boolean targetChecked."));
    }
    op.hasTargetChecked = true;
    napi_value ecVal = nullptr;
    if (napi_get_named_property(env, argv[0], "expectedChecked", &ecVal) == napi_ok && ecVal) {
      napi_valuetype ecvt = napi_undefined;
      napi_typeof(env, ecVal, &ecvt);
      if (ecvt == napi_boolean) {
        napi_get_value_bool(env, ecVal, &op.expectedChecked);
        op.hasExpectedChecked = true;
      }
    }
  } else if (op.action == "set_value") {
    napi_value vVal = nullptr;
    if (napi_get_named_property(env, argv[0], "value", &vVal) != napi_ok || !vVal) {
      return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "set_value requires string or number value."));
    }
    napi_valuetype vvt = napi_undefined;
    napi_typeof(env, vVal, &vvt);
    if (vvt == napi_string) {
      size_t slen = 0;
      napi_get_value_string_utf8(env, vVal, nullptr, 0, &slen);
      if (slen > 4000) {
        return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "text_too_long", "set_value string exceeds 4000 bytes."));
      }
      op.stringValue.resize(slen);
      if (slen > 0) napi_get_value_string_utf8(env, vVal, op.stringValue.data(), slen + 1, &slen);
      op.hasStringValue = true;
    } else if (vvt == napi_number) {
      double dv = 0.0;
      if (napi_get_value_double(env, vVal, &dv) != napi_ok || !std::isfinite(dv)) {
        return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "set_value numeric value must be finite."));
      }
      op.numberValue = dv;
      op.hasNumberValue = true;
    } else {
      return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "set_value requires string or finite number value."));
    }
    napi_value evVal = nullptr;
    if (napi_get_named_property(env, argv[0], "expectedValue", &evVal) == napi_ok && evVal) {
      napi_valuetype evvt = napi_undefined;
      napi_typeof(env, evVal, &evvt);
      if (evvt == napi_string) {
        if (ReadJsOptionalStringProp(env, argv[0], "expectedValue", &op.expectedValue)) {
          op.hasExpectedValue = true;
        }
      }
    }
  }

  int32_t timeoutMs = 2500;
  napi_value timeoutVal = nullptr;
  if (napi_get_named_property(env, argv[0], "timeoutMs", &timeoutVal) == napi_ok &&
      napi_get_value_int32(env, timeoutVal, &timeoutMs) == napi_ok) {
    timeoutMs = std::clamp(timeoutMs, 200, 5000);
  }

  int64_t parsedSeq = -1;
  int64_t parsedGen = 0;
  napi_value baseSeqVal = nullptr;
  napi_value baseGenVal = nullptr;
  if (napi_get_named_property(env, argv[0], "baselineSignalSeq", &baseSeqVal) != napi_ok ||
      napi_get_value_int64(env, baseSeqVal, &parsedSeq) != napi_ok || parsedSeq < 0 ||
      napi_get_named_property(env, argv[0], "baselineMonitorGen", &baseGenVal) != napi_ok ||
      napi_get_value_int64(env, baseGenVal, &parsedGen) != napi_ok || parsedGen <= 0) {
    return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "takeover_signal_evidence_inconsistent", "performScopedAxAction requires valid baselineSignalSeq and baselineMonitorGen."));
  }
  op.baselineSignalSeq = static_cast<uint64_t>(parsedSeq);
  op.baselineMonitorGen = static_cast<uint64_t>(parsedGen);

  {
    std::lock_guard<std::mutex> rlk(gTakeoverResolveMutex);
    const uint64_t curWatchGen = gActiveWatchGen.load(std::memory_order_acquire);
    const uint64_t curProd = gProducerState.load(std::memory_order_acquire);
    const uint64_t curProdSeq = (UnpackGen(curProd) == curWatchGen) ? UnpackSeq(curProd) : 0;
    const uint64_t maxKnownSeq = (gResolvedActiveGen == curWatchGen) ? std::max(gResolvedLatestSeq, curProdSeq) : curProdSeq;
    if (op.baselineMonitorGen != curWatchGen || op.baselineSignalSeq > maxKnownSeq) {
      return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "takeover_signal_evidence_inconsistent", "performScopedAxAction baseline watch generation or signal cursor is inconsistent."));
    }
  }

  op.deadlineMs = NowMs() + timeoutMs;
  op.expectedEmergencySeq = gGlobalEmergencySeq.load(std::memory_order_acquire);
  InstallMainThreadFocusObserverIfNeeded();
  RefreshMainThreadFocusSnapshot(false, 0);

  auto preState = std::make_shared<ScopedDirectUiOpState>();
  {
    std::lock_guard<std::mutex> slk(gScopedDirectUiMutex);
    if (gCancelledScopedOpIds.count(op.operationId) > 0 ||
        gGlobalEmergencySeq.load(std::memory_order_acquire) != op.expectedEmergencySeq) {
      return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "cancelled", "Scoped Direct-UI action cancelled prior to enqueue."));
    }
    if (gScopedActiveTargetKeys.count(op.targetKey) > 0) {
      return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "target_window_conflict", "Target window already has an active concurrent macOS AX operation."));
    }
    gScopedActiveTargetKeys.insert(op.targetKey);
    gScopedDirectUiStates[op.operationId] = preState;
  }
  op.preRegisteredState = preState;

  return ScheduleDedicatedAsyncWork<ScopedAxActionResult>(
      env,
      "computer_use_perform_scoped_ax_action",
      [op](uint64_t) -> ScopedAxActionResult {
        return RunScopedAxActionWorker(op);
      },
      ScopedAxActionResultToJs);
}

// ---------------------------------------------------------------------------
// Generalized Independent Window-Local Coordinate Input (macOS Public NSEvent -> CGEventPostToPid)
// ---------------------------------------------------------------------------
// All AppKit NSEvent construction happens strictly on the main thread (inside PerformScopedWindowCoordActionApi)
// and is copied to owned CGEventRef objects before handing off to the dedicated GCD worker thread.
// The worker thread NEVER calls AppKit/NSEvent and NEVER posts to kCGHIDEventTap (human cursor stays untouched).

bool IsAllowedScopedCoordActionName(const std::string& action) {
  return action == "click" || action == "double_click" || action == "right_click" || action == "drag";
}

std::atomic<int32_t> gScopedCoordEventCounter{10000};

struct ScopedCoordEventItem {
  ScopedCFRef<CGEventRef> event;
  ScopedCFRef<CGEventRef> abortReleaseUpEvent;
  int32_t sleepAfterMs = 0;
  bool marksButtonDown = false;
  bool marksButtonUp = false;
  bool isDragStep = false;
};

struct ScopedWindowCoordActionArgs {
  std::string operationId;
  std::string targetKey;
  int32_t pid = 0;
  int64_t windowNumber = 0;
  std::string action;
  std::string clickDelivery = "standard";
  std::string coordDeliveryProfile = "standard";
  double x = 0.0;
  double y = 0.0;
  double fromX = 0.0;
  double fromY = 0.0;
  double toX = 0.0;
  double toY = 0.0;
  int32_t durationMs = 320;
  int32_t steps = 8;
  int64_t deadlineMs = 0;
  uint64_t expectedEmergencySeq = 0;
  uint64_t baselineSignalSeq = 0;
  uint64_t baselineMonitorGen = 0;
  std::shared_ptr<ScopedDirectUiOpState> preRegisteredState;
  std::shared_ptr<std::vector<ScopedCoordEventItem>> prebuiltEvents;
};

struct ScopedWindowCoordResult {
  bool ok = false;
  std::string errorCode;
  std::string error;
  bool dispatched = false;
  bool sideEffectPossible = false;
  bool retrySafe = true;
  std::string outcomeState;
  std::string deliveryChannel = "macos_nsevent_post_to_pid";
  std::string action;
  std::string coordDeliveryProfile;
  std::string diagnosticStage;
  std::string diagnosticAxError;
  bool windowWasFrontmost = false;
  bool focusStolenByTarget = false;
  int32_t stepsCompleted = 0;
  bool dragInterrupted = false;
  bool mouseUpReleased = false;
  bool hasPointerObservation = false;
  bool ptrObservationValid = false;
  bool ptrWindowComplete = false;
  uint64_t ptrExternalMouseEvents = 0;
  uint64_t ptrOwnMouseEchoEvents = 0;
  uint64_t ptrControlEpochDelta = 0;
  double ptrNetCursorDisplacement = 0.0;
  std::vector<std::string> ptrInvalidReasons;
  bool hasWorkerTiming = false;
  uint64_t workerEnterNs = 0;
  uint64_t workerDispatchStartNs = 0;
  uint64_t workerDispatchEndNs = 0;
  uint64_t workerExitNs = 0;
  bool hasPointerAnchor = false;
  bool anchorVisibleOnScreen = false;
  std::string anchorVisibilityReason;
  double anchorScreenX = 0.0;
  double anchorScreenY = 0.0;
};

ScopedWindowCoordResult MakeScopedCoordPreError(
    const std::string& code,
    const std::string& msg,
    const std::string& action,
    const std::string& diagStage = "",
    const std::string& diagAxError = "") {
  ScopedWindowCoordResult r;
  r.ok = false;
  r.errorCode = code;
  r.error = msg;
  r.dispatched = false;
  r.sideEffectPossible = false;
  r.retrySafe = true;
  r.outcomeState = "rejected_before_dispatch";
  r.action = action;
  r.diagnosticStage = diagStage;
  r.diagnosticAxError = diagAxError;
  r.hasPointerObservation = true;
  r.ptrObservationValid = false;
  r.ptrWindowComplete = false;
  r.ptrInvalidReasons.push_back("window_incomplete");
  return r;
}

ScopedCFRef<CGEventRef> BuildPublicWindowMouseCgEventOnMainThread(
    int64_t windowNumber,
    NSEventType evType,
    double winLocalTopX,
    double winLocalTopY,
    double primaryDisplayHeight,
    int32_t clickCount,
    int32_t explicitEventNumber = 0) {
  @autoreleasepool {
    const int32_t evNum = (explicitEventNumber > 0)
        ? explicitEventNumber
        : gScopedCoordEventCounter.fetch_add(1, std::memory_order_relaxed);
    const NSPoint nsLoc = NSMakePoint(winLocalTopX, primaryDisplayHeight - winLocalTopY);
    const NSTimeInterval ts = [[NSProcessInfo processInfo] systemUptime];
    const float pressure = (evType == NSEventTypeLeftMouseDown ||
                            evType == NSEventTypeLeftMouseDragged ||
                            evType == NSEventTypeRightMouseDown)
        ? 1.0f
        : 0.0f;
    NSEvent* nsEv = [NSEvent mouseEventWithType:evType
                                       location:nsLoc
                                  modifierFlags:0
                                      timestamp:ts
                                   windowNumber:static_cast<NSInteger>(windowNumber)
                                        context:nil
                                    eventNumber:evNum
                                     clickCount:clickCount
                                       pressure:pressure];
    if (!nsEv) return ScopedCFRef<CGEventRef>(nullptr);
    CGEventRef rawCg = [nsEv CGEvent];
    if (!rawCg) return ScopedCFRef<CGEventRef>(nullptr);
    CGEventRef copied = CGEventCreateCopy(rawCg);
    if (!copied) return ScopedCFRef<CGEventRef>(nullptr);
    CGEventSetIntegerValueField(copied, kCGEventSourceUserData, gEventMagic);
    CGEventSetIntegerValueField(copied, kCGMouseEventWindowUnderMousePointer, windowNumber);
    CGEventSetIntegerValueField(copied, kCGMouseEventWindowUnderMousePointerThatCanHandleThisEvent, windowNumber);
    return ScopedCFRef<CGEventRef>(copied);
  }
}

ScopedWindowCoordResult RunScopedWindowCoordActionWorker(const ScopedWindowCoordActionArgs& op) {
  const uint64_t workerEnterNs = NowUptimeRawNs();
  const int64_t deadlineMs = op.deadlineMs;
  const uint64_t expectedEmergencySeq = op.expectedEmergencySeq;

  if (op.pid <= 0 || op.windowNumber <= 0) {
    return MakeScopedCoordPreError("invalid_arguments", "performScopedWindowCoordAction requires positive pid and windowNumber.", op.action);
  }
  if (op.pid == static_cast<int32_t>(getpid())) {
    return MakeScopedCoordPreError(
        "self_process_input_denied",
        "Independent coordinate input onto FlopsDesktop's own process is disabled.",
        op.action);
  }
  if (gGlobalEmergencySeq.load(std::memory_order_acquire) != expectedEmergencySeq) {
    return MakeScopedCoordPreError("cancelled", "Scoped coordinate action cancelled by global stop prior to execution.", op.action);
  }
  if (NowMs() >= deadlineMs) {
    return MakeScopedCoordPreError("operation_timeout", "Scoped coordinate action expired before execution.", op.action);
  }
  if (gCheckboxInFlight.load(std::memory_order_acquire)) {
    return MakeScopedCoordPreError("control_busy", "Exclusive direct UI operation is in progress.", op.action);
  }
  {
    std::unique_lock<std::mutex> injectProbe(gInjectMutex, std::try_to_lock);
    if (!injectProbe.owns_lock() || gInjectionActive.load(std::memory_order_acquire)) {
      return MakeScopedCoordPreError("control_busy", "Shared hardware input action is currently in progress.", op.action);
    }
  }
  if (gFaultListenerLost.load(std::memory_order_acquire) || !IsMonitorHealthyNow()) {
    return MakeScopedCoordPreError("input_listener_unavailable", "macOS physical input monitor is unavailable.", op.action);
  }
  if (!AXIsProcessTrusted()) {
    return MakeScopedCoordPreError("accessibility_denied", "macOS Accessibility permission is not granted.", op.action);
  }
  const SessionState preSess = QuerySessionState();
  if (!preSess.onConsole || preSess.screenLocked) {
    return MakeScopedCoordPreError("session_locked", "macOS GUI session is locked.", op.action);
  }
  if (QuerySecureEventInputEnabled()) {
    return MakeScopedCoordPreError("secure_input_active", "macOS Secure Event Input is active.", op.action);
  }
  std::string targetBundleId;
  std::string targetAppName;
  ResolveProcessIdentityThreadSafe(op.pid, &targetBundleId, &targetAppName);
  if (IsSensitiveMacosProcess(op.pid, targetBundleId, targetAppName)) {
    return MakeScopedCoordPreError(
        "sensitive_window_denied",
        "Refusing independent coordinate input on a sensitive system or password-manager window.",
        op.action);
  }
  if (!op.prebuiltEvents || op.prebuiltEvents->empty()) {
    return MakeScopedCoordPreError(
        "coord_event_build_failed",
        "Failed to pre-build window-scoped NSEvent/CGEvent sequence.",
        op.action);
  }

  std::shared_ptr<ScopedDirectUiOpState> scopedState = op.preRegisteredState;
  if (!scopedState) {
    return MakeScopedCoordPreError("cancelled", "Missing pre-registered scoped state.", op.action);
  }
  {
    std::lock_guard<std::mutex> slk(gScopedDirectUiMutex);
    if (gGlobalEmergencySeq.load(std::memory_order_acquire) != expectedEmergencySeq ||
        gCancelledScopedOpIds.count(op.operationId) > 0 ||
        scopedState->cancelRequested.load(std::memory_order_acquire) ||
        scopedState->phase.load(std::memory_order_acquire) == static_cast<int>(DirectDispatchPhase::AbortedBeforeDispatch)) {
      return MakeScopedCoordPreError("cancelled", "Scoped coordinate action was cancelled before worker execution.", op.action);
    }
    gScopedActiveOpsCount.fetch_add(1, std::memory_order_acq_rel);
  }
  struct ScopedCoordGuard {
    std::string opId;
    std::string targetKey;
    std::shared_ptr<ScopedDirectUiOpState> mine;
    ~ScopedCoordGuard() {
      gScopedActiveOpsCount.fetch_sub(1, std::memory_order_acq_rel);
      std::lock_guard<std::mutex> slk(gScopedDirectUiMutex);
      auto it = gScopedDirectUiStates.find(opId);
      if (it != gScopedDirectUiStates.end() && it->second == mine) {
        gScopedDirectUiStates.erase(it);
      }
      gScopedActiveTargetKeys.erase(targetKey);
      for (auto wit = gScopedActiveRealWindows.begin(); wit != gScopedActiveRealWindows.end();) {
        if (wit->opId == opId) {
          if (wit->axWin) CFRelease(wit->axWin);
          wit = gScopedActiveRealWindows.erase(wit);
        } else {
          ++wit;
        }
      }
    }
  } guard{op.operationId, op.targetKey, scopedState};

  auto checkPreAbort = [&](ScopedWindowCoordResult* outErr) -> bool {
    if (gFaultListenerLost.load(std::memory_order_acquire) || !IsMonitorHealthyNow()) {
      *outErr = MakeScopedCoordPreError("input_listener_unavailable", "macOS input monitor faulted before dispatch.", op.action);
      return true;
    }
    if (gGlobalEmergencySeq.load(std::memory_order_acquire) != expectedEmergencySeq ||
        scopedState->cancelRequested.load(std::memory_order_acquire) ||
        scopedState->phase.load(std::memory_order_acquire) == static_cast<int>(DirectDispatchPhase::AbortedBeforeDispatch)) {
      *outErr = MakeScopedCoordPreError("cancelled", "Scoped coordinate action cancelled before dispatch.", op.action);
      return true;
    }
    const SessionState sess = QuerySessionState();
    if (!sess.onConsole || sess.screenLocked) {
      *outErr = MakeScopedCoordPreError("session_locked", "macOS GUI session became locked before dispatch.", op.action);
      return true;
    }
    if (QuerySecureEventInputEnabled()) {
      *outErr = MakeScopedCoordPreError("secure_input_active", "macOS Secure Event Input became active before dispatch.", op.action);
      return true;
    }
    if (NowMs() >= deadlineMs) {
      *outErr = MakeScopedCoordPreError("operation_timeout", "Scoped coordinate action timed out before dispatch.", op.action);
      return true;
    }
    return false;
  };

  // 1. Register real-window mutex & verify live CG window bounds
  {
    std::lock_guard<std::mutex> slk(gScopedDirectUiMutex);
    for (const auto& active : gScopedActiveRealWindows) {
      if ((active.windowId > 0 && active.windowId == op.windowNumber) ||
          (active.isKeyboard && active.pid > 0 && active.pid == op.pid)) {
        return MakeScopedCoordPreError(
            "target_window_conflict",
            "Resolved macOS window or process already has an active concurrent independent operation.",
            op.action);
      }
    }
    gScopedActiveRealWindows.push_back({op.operationId, nullptr, op.windowNumber, op.pid, false});
  }

  CGRect liveBounds = CGRectZero;
  if (!QueryExactCgWindowBoundsForPid(op.pid, op.windowNumber, &liveBounds) ||
      liveBounds.size.width < 20.0 || liveBounds.size.height < 20.0) {
    return MakeScopedCoordPreError(
        "target_not_found",
        "Bound macOS window no longer exists or is minimized/too small for coordinate input.",
        op.action);
  }
  auto pointInsideWindow = [&](double px, double py) -> bool {
    return std::isfinite(px) && std::isfinite(py) &&
           px >= 0.0 && py >= 0.0 &&
           px < liveBounds.size.width && py < liveBounds.size.height;
  };
  if (op.action == "drag") {
    if (!pointInsideWindow(op.fromX, op.fromY) || !pointInsideWindow(op.toX, op.toY)) {
      return MakeScopedCoordPreError(
          "out_of_bounds",
          "Drag coordinates fall outside the live window bounds; re-observe the window.",
          op.action);
    }
  } else {
    if (!pointInsideWindow(op.x, op.y)) {
      return MakeScopedCoordPreError(
          "out_of_bounds",
          "Click coordinates fall outside the live window bounds; re-observe the window.",
          op.action);
    }
  }

  ScopedWindowCoordResult abortRes;
  if (checkPreAbort(&abortRes)) return abortRes;

  // 2. Verify unconsumed critical takeover signals (real physical input ONLY; passive focus/viewing is NOT takeover)
  const ScopedSignalCheckOutcome sigCheck = CheckUnconsumedTakeoverSignalsForScopedOp(
      op.pid, op.windowNumber, op.baselineSignalSeq, op.baselineMonitorGen, false);
  if (!sigCheck.ok) {
    return MakeScopedCoordPreError(sigCheck.errorCode, sigCheck.error, op.action, sigCheck.diagStage, sigCheck.diagAxError);
  }

  ScopedCFRef<AXUIElementRef> targetAppEl(AXUIElementCreateApplication(static_cast<pid_t>(op.pid)));
  const ThreadSafeFocusedWindowInfo fgInfo = QueryFocusedWindowThreadSafe(
      std::min<int64_t>(deadlineMs, NowMs() + 120), targetAppEl.ref, op.pid, nullptr);
  bool windowWasFrontmost = false;
  if (fgInfo.valid && fgInfo.pid == op.pid) {
    const bool provablyDifferent = (fgInfo.windowId > 0 && fgInfo.windowId != op.windowNumber);
    windowWasFrontmost = !provablyDifferent;
  }

  // Re-check takeover signals right before atomic commit
  const ScopedSignalCheckOutcome finalSigCheck = CheckUnconsumedTakeoverSignalsForScopedOp(
      op.pid, op.windowNumber, sigCheck.checkedSeq, op.baselineMonitorGen, false);
  if (!finalSigCheck.ok) {
    return MakeScopedCoordPreError(finalSigCheck.errorCode, finalSigCheck.error, op.action, finalSigCheck.diagStage, finalSigCheck.diagAxError);
  }
  uint64_t midCheckedSeq = finalSigCheck.checkedSeq;

  if (checkPreAbort(&abortRes)) return abortRes;
  if ((deadlineMs - NowMs()) <= 50) {
    return MakeScopedCoordPreError("operation_timeout", "Insufficient remaining time budget before coordinate dispatch.", op.action);
  }

  // Compute live visual pointer anchor (strictly indicator; occluded point still dispatches background event!)
  const double anchorLocalX = (op.action == "drag") ? op.toX : op.x;
  const double anchorLocalY = (op.action == "drag") ? op.toY : op.y;
  const double anchorScreenX = liveBounds.origin.x + anchorLocalX;
  const double anchorScreenY = liveBounds.origin.y + anchorLocalY;
  bool anchorVisible = false;
  std::string anchorReason = "bounds_unavailable";
  {
    const auto zSnap = SnapshotOnScreenLayer0Windows();
    const TargetPointVisibility vis = EvaluateTargetPointVisibility(
        zSnap, op.pid, op.windowNumber, anchorScreenX, anchorScreenY);
    anchorVisible = vis.visibleOnScreen;
    anchorReason = vis.visibilityReason;
  }

  // 3. Atomic PreDispatch -> Dispatched commit
  {
    int expectedPhase = static_cast<int>(DirectDispatchPhase::PreDispatch);
    if (!scopedState->phase.compare_exchange_strong(
            expectedPhase, static_cast<int>(DirectDispatchPhase::Dispatched), std::memory_order_acq_rel)) {
      return MakeScopedCoordPreError("cancelled", "Scoped coordinate action cancelled at dispatch boundary.", op.action);
    }
  }

  // Pointer observation pre-snapshot
  const bool obsPreAxTrusted = AXIsProcessTrusted();
  const bool obsPreFault = gFaultListenerLost.load(std::memory_order_acquire);
  const bool obsPreHealthy = IsMonitorHealthyNow();
  const uint64_t obsPreMonSeq = gMonitorLifecycleSeq.load(std::memory_order_acquire);
  const uint64_t obsPreExt = gExternalMouseEventCount.load(std::memory_order_acquire);
  const uint64_t obsPreOwn = gMouseOwnEchoCount.load(std::memory_order_acquire);
  const uint64_t obsPreEpoch = gControlEpoch.load(std::memory_order_acquire);
  double obsPreX = 0.0, obsPreY = 0.0;
  const bool obsPreCursorOk = TrySampleCursorLocationDirect(&obsPreX, &obsPreY);

  // 4. Post pre-built CGEvents directly to target PID (NEVER kCGHIDEventTap!)
  const uint64_t dispatchStartNs = NowUptimeRawNs();
  bool buttonDownActive = false;
  CGEventRef lastAbortUpEv = nullptr;
  int32_t stepsCompleted = 0;
  bool abortedMidDispatch = false;
  bool mouseUpReleased = false;
  std::string midAbortCode;
  std::string midAbortError;
  std::string midAbortStage;
  std::string midAbortDiag;

  auto checkMidAbort = [&]() -> bool {
    if (gFaultListenerLost.load(std::memory_order_acquire) || !IsMonitorHealthyNow()) {
      midAbortCode = "input_listener_unavailable";
      midAbortError = "macOS input monitor faulted during coordinate action.";
      return true;
    }
    if (gGlobalEmergencySeq.load(std::memory_order_acquire) != expectedEmergencySeq ||
        scopedState->cancelRequested.load(std::memory_order_acquire)) {
      midAbortCode = "cancelled";
      midAbortError = "Scoped coordinate action cancelled during dispatch.";
      return true;
    }
    const SessionState sess = QuerySessionState();
    if (!sess.onConsole || sess.screenLocked) {
      midAbortCode = "session_locked";
      midAbortError = "macOS GUI session became locked during coordinate action.";
      return true;
    }
    if (QuerySecureEventInputEnabled()) {
      midAbortCode = "secure_input_active";
      midAbortError = "macOS Secure Event Input became active during coordinate action.";
      return true;
    }
    const ScopedSignalCheckOutcome midSig = CheckUnconsumedTakeoverSignalsForScopedOp(
        op.pid, op.windowNumber, midCheckedSeq, op.baselineMonitorGen, false);
    if (!midSig.ok) {
      midAbortCode = midSig.errorCode;
      midAbortError = midSig.error;
      midAbortStage = midSig.diagStage;
      midAbortDiag = midSig.diagAxError;
      return true;
    }
    midCheckedSeq = midSig.checkedSeq;
    if (NowMs() >= deadlineMs) {
      midAbortCode = "operation_timeout";
      midAbortError = "Scoped coordinate action timed out mid-dispatch.";
      return true;
    }
    return false;
  };

  auto releaseButtonIfDown = [&]() {
    if (buttonDownActive && lastAbortUpEv != nullptr) {
      CGEventSetTimestamp(lastAbortUpEv, NowUptimeRawNs());
      CGEventPostToPid(static_cast<pid_t>(op.pid), lastAbortUpEv);
      buttonDownActive = false;
      mouseUpReleased = true;
    }
  };

  const auto& events = *op.prebuiltEvents;
  for (size_t i = 0; i < events.size(); ++i) {
    const auto& item = events[i];
    if (i > 0 && checkMidAbort()) {
      abortedMidDispatch = true;
      releaseButtonIfDown();
      break;
    }
    if (!item.event) {
      abortedMidDispatch = true;
      midAbortCode = "coord_event_build_failed";
      midAbortError = "Encountered null pre-built CGEvent during coordinate dispatch.";
      releaseButtonIfDown();
      break;
    }
    CGEventSetTimestamp(item.event.ref, NowUptimeRawNs());
    CGEventPostToPid(static_cast<pid_t>(op.pid), item.event.ref);
    if (item.marksButtonDown) {
      buttonDownActive = true;
    }
    if (item.abortReleaseUpEvent) {
      lastAbortUpEv = item.abortReleaseUpEvent.ref;
    }
    if (item.marksButtonUp) {
      buttonDownActive = false;
      mouseUpReleased = true;
    }
    if (item.isDragStep) {
      stepsCompleted += 1;
    }
    if (item.sleepAfterMs > 0) {
      int32_t remainMs = item.sleepAfterMs;
      while (remainMs > 0) {
        const int32_t chunk = std::min<int32_t>(remainMs, 10);
        usleep(static_cast<useconds_t>(chunk * 1000));
        remainMs -= chunk;
        if (checkMidAbort()) {
          abortedMidDispatch = true;
          releaseButtonIfDown();
          break;
        }
      }
      if (abortedMidDispatch) break;
    }
  }
  // Defensive guarantee: never leave a button stuck down if loop ended unexpectedly
  if (buttonDownActive) {
    releaseButtonIfDown();
  }
  const uint64_t dispatchEndNs = NowUptimeRawNs();

  // Brief settle (15ms) before checking if target app self-activated (honest focus_stolen_by_target reporting)
  if (!abortedMidDispatch && (deadlineMs - NowMs()) > 40) {
    usleep(15000);
  }
  bool focusStolenByTarget = false;
  if (!windowWasFrontmost && fgInfo.valid && fgInfo.pid > 0 && fgInfo.pid != op.pid && (deadlineMs - NowMs()) > 20) {
    const int64_t fgCheckDeadline = std::min(deadlineMs, NowMs() + 120);
    const ThreadSafeFocusedWindowInfo postFg = QueryFocusedWindowThreadSafe(
        fgCheckDeadline, targetAppEl.ref, op.pid, nullptr);
    if (postFg.valid && postFg.pid == op.pid) {
      focusStolenByTarget = true;
    }
  }

  ScopedWindowCoordResult r;
  r.dispatched = true;
  r.sideEffectPossible = true;
  r.retrySafe = false;
  r.deliveryChannel = "macos_nsevent_post_to_pid";
  r.action = op.action;
  r.coordDeliveryProfile = op.coordDeliveryProfile;
  r.windowWasFrontmost = windowWasFrontmost;
  r.focusStolenByTarget = focusStolenByTarget;
  r.stepsCompleted = stepsCompleted;
  r.dragInterrupted = abortedMidDispatch && (op.action == "drag");
  r.mouseUpReleased = mouseUpReleased;
  r.hasWorkerTiming = true;
  r.workerEnterNs = workerEnterNs;
  r.workerDispatchStartNs = dispatchStartNs;
  r.workerDispatchEndNs = dispatchEndNs;
  r.hasPointerAnchor = true;
  r.anchorVisibleOnScreen = anchorVisible;
  r.anchorVisibilityReason = anchorReason;
  r.anchorScreenX = anchorScreenX;
  r.anchorScreenY = anchorScreenY;

  if (abortedMidDispatch) {
    r.ok = false;
    r.errorCode = midAbortCode.empty() ? "cancelled" : midAbortCode;
    r.error = midAbortError.empty() ? "Scoped coordinate action aborted mid-dispatch." : midAbortError;
    r.outcomeState = "aborted_mid_dispatch";
    r.diagnosticStage = midAbortStage;
    r.diagnosticAxError = midAbortDiag;
  } else {
    r.ok = true;
    r.outcomeState = "dispatched_coord";
  }

  // Pointer observation post-snapshot
  const bool obsPostAxTrusted = AXIsProcessTrusted();
  const bool obsPostFault = gFaultListenerLost.load(std::memory_order_acquire);
  const bool obsPostHealthy = IsMonitorHealthyNow();
  const uint64_t obsPostMonSeq = gMonitorLifecycleSeq.load(std::memory_order_acquire);
  const uint64_t obsPostExt = gExternalMouseEventCount.load(std::memory_order_acquire);
  const uint64_t obsPostOwn = gMouseOwnEchoCount.load(std::memory_order_acquire);
  const uint64_t obsPostEpoch = gControlEpoch.load(std::memory_order_acquire);
  double obsPostX = 0.0, obsPostY = 0.0;
  const bool obsPostCursorOk = TrySampleCursorLocationDirect(&obsPostX, &obsPostY);
  const bool obsCancelled = (gGlobalEmergencySeq.load(std::memory_order_acquire) != expectedEmergencySeq ||
                             scopedState->cancelRequested.load(std::memory_order_acquire));

  std::vector<std::string> reasons;
  if (!obsPreAxTrusted || !obsPostAxTrusted) PushUniqueReason(&reasons, "permission_missing");
  if (obsPreFault || obsPostFault) PushUniqueReason(&reasons, "listener_faulted");
  if (!obsPreHealthy || !obsPostHealthy) PushUniqueReason(&reasons, "listener_unhealthy");
  if (obsPreMonSeq != obsPostMonSeq) PushUniqueReason(&reasons, "listener_interrupted_or_recovered");
  if (obsCancelled) PushUniqueReason(&reasons, "cancelled");
  if (!obsPreCursorOk) PushUniqueReason(&reasons, "pre_sample_unavailable");
  if (!obsPostCursorOk) PushUniqueReason(&reasons, "post_sample_unavailable");
  if (obsPostExt < obsPreExt || obsPostOwn < obsPreOwn || obsPostEpoch < obsPreEpoch) {
    PushUniqueReason(&reasons, "window_incomplete");
  }
  const double netDisp = (obsPreCursorOk && obsPostCursorOk) ? std::hypot(obsPostX - obsPreX, obsPostY - obsPreY) : -1.0;
  if (obsPreCursorOk && obsPostCursorOk && (!std::isfinite(netDisp) || netDisp < 0.0)) {
    PushUniqueReason(&reasons, "malformed_observation");
  }
  r.hasPointerObservation = true;
  if (reasons.empty()) {
    r.ptrObservationValid = true;
    r.ptrWindowComplete = true;
    r.ptrExternalMouseEvents = obsPostExt - obsPreExt;
    r.ptrOwnMouseEchoEvents = obsPostOwn - obsPreOwn;
    r.ptrControlEpochDelta = obsPostEpoch - obsPreEpoch;
    r.ptrNetCursorDisplacement = netDisp;
  } else {
    r.ptrObservationValid = false;
    r.ptrWindowComplete = false;
    r.ptrInvalidReasons = std::move(reasons);
  }
  r.workerExitNs = NowUptimeRawNs();
  return r;
}

napi_value ScopedWindowCoordResultToJs(napi_env env, const ScopedWindowCoordResult& r) {
  napi_value obj = r.ok ? MakeOkResult(env) : MakeErrorResult(env, r.errorCode, r.error);
  SetPropBool(env, obj, "dispatched", r.dispatched);
  if (r.dispatched) {
    napi_value nullVal;
    napi_get_null(env, &nullVal);
    napi_set_named_property(env, obj, "changed", nullVal);
  } else {
    SetPropBool(env, obj, "changed", false);
  }
  SetPropBool(env, obj, "sideEffectPossible", r.sideEffectPossible);
  SetPropBool(env, obj, "retrySafe", r.retrySafe);
  if (!r.outcomeState.empty()) SetPropString(env, obj, "outcomeState", r.outcomeState);
  if (!r.deliveryChannel.empty()) SetPropString(env, obj, "deliveryChannel", r.deliveryChannel);
  if (!r.action.empty()) SetPropString(env, obj, "action", r.action);
  if (!r.coordDeliveryProfile.empty()) SetPropString(env, obj, "coordDeliveryProfile", r.coordDeliveryProfile);
  if (!r.diagnosticStage.empty()) SetPropString(env, obj, "diagnosticStage", r.diagnosticStage);
  if (!r.diagnosticAxError.empty()) SetPropString(env, obj, "diagnosticAxError", r.diagnosticAxError);
  SetPropBool(env, obj, "windowWasFrontmost", r.windowWasFrontmost);
  SetPropBool(env, obj, "focusStolenByTarget", r.focusStolenByTarget);
  SetPropInt32(env, obj, "stepsCompleted", r.stepsCompleted);
  SetPropBool(env, obj, "dragInterrupted", r.dragInterrupted);
  SetPropBool(env, obj, "mouseUpReleased", r.mouseUpReleased);

  napi_value po;
  napi_create_object(env, &po);
  SetPropInt32(env, po, "version", 1);
  SetPropBool(env, po, "observationValid", r.ptrObservationValid);
  SetPropBool(env, po, "windowComplete", r.ptrWindowComplete);
  napi_set_named_property(env, po, "invalidReasons", MakeStringArray(env, r.ptrInvalidReasons));
  if (r.ptrObservationValid) {
    SetPropInt64(env, po, "observedExternalMouseEvents", static_cast<int64_t>(r.ptrExternalMouseEvents));
    SetPropInt64(env, po, "observedOwnMouseEchoEvents", static_cast<int64_t>(r.ptrOwnMouseEchoEvents));
    SetPropInt64(env, po, "controlEpochDelta", static_cast<int64_t>(r.ptrControlEpochDelta));
    SetPropDouble(env, po, "netCursorDisplacement", r.ptrNetCursorDisplacement);
  } else {
    napi_value nullVal;
    napi_get_null(env, &nullVal);
    napi_set_named_property(env, po, "observedExternalMouseEvents", nullVal);
    napi_set_named_property(env, po, "observedOwnMouseEchoEvents", nullVal);
    napi_set_named_property(env, po, "controlEpochDelta", nullVal);
    napi_set_named_property(env, po, "netCursorDisplacement", nullVal);
  }
  napi_set_named_property(env, obj, "pointerObservation", po);

  if (r.hasWorkerTiming && r.workerEnterNs > 0 && r.workerExitNs >= r.workerEnterNs) {
    napi_value wt;
    napi_create_object(env, &wt);
    SetPropString(env, wt, "clockSource", "darwin_clock_uptime_raw_ns");
    SetPropString(env, wt, "enterNs", std::to_string(r.workerEnterNs));
    SetPropString(env, wt, "exitNs", std::to_string(r.workerExitNs));
    if (r.workerDispatchStartNs > 0) SetPropString(env, wt, "dispatchStartNs", std::to_string(r.workerDispatchStartNs));
    if (r.workerDispatchEndNs > 0) SetPropString(env, wt, "dispatchEndNs", std::to_string(r.workerDispatchEndNs));
    napi_set_named_property(env, obj, "workerTiming", wt);
  }
  if (r.hasPointerAnchor) {
    napi_value pa;
    napi_create_object(env, &pa);
    SetPropBool(env, pa, "visibleOnScreen", r.anchorVisibleOnScreen);
    SetPropString(env, pa, "visibilityReason", r.anchorVisibilityReason);
    if (r.anchorVisibleOnScreen) {
      SetPropDouble(env, pa, "screenX", r.anchorScreenX);
      SetPropDouble(env, pa, "screenY", r.anchorScreenY);
    }
    napi_set_named_property(env, obj, "pointerAnchor", pa);
  }
  return obj;
}

napi_value PerformScopedWindowCoordActionApi(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 1) {
    return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "performScopedWindowCoordAction requires an options object."));
  }
  napi_valuetype vt = napi_undefined;
  napi_typeof(env, argv[0], &vt);
  if (vt != napi_object) {
    return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "performScopedWindowCoordAction argument must be an object."));
  }

  ScopedWindowCoordActionArgs op;
  napi_value pidVal = nullptr;
  if (napi_get_named_property(env, argv[0], "pid", &pidVal) != napi_ok ||
      napi_get_value_int32(env, pidVal, &op.pid) != napi_ok || op.pid <= 0) {
    return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "performScopedWindowCoordAction requires positive integer pid."));
  }
  if (op.pid == static_cast<int32_t>(getpid())) {
    return ResolvedPromise(
        env,
        MakeCheckboxSyncPreError(
            env,
            "self_process_input_denied",
            "Independent coordinate input onto FlopsDesktop's own process is disabled."));
  }
  napi_value winNumVal = nullptr;
  if (napi_get_named_property(env, argv[0], "windowNumber", &winNumVal) != napi_ok ||
      napi_get_value_int64(env, winNumVal, &op.windowNumber) != napi_ok || op.windowNumber <= 0) {
    return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "missing_target_identity", "performScopedWindowCoordAction requires positive windowNumber."));
  }
  if (!ReadJsOptionalStringProp(env, argv[0], "operationId", &op.operationId) ||
      !ReadJsOptionalStringProp(env, argv[0], "targetKey", &op.targetKey) ||
      !ReadJsOptionalStringProp(env, argv[0], "action", &op.action) ||
      op.operationId.empty() || op.targetKey.empty() || !IsAllowedScopedCoordActionName(op.action)) {
    return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "Invalid operationId, targetKey, or coordinate action name."));
  }

  auto readRequiredFiniteNonNegDouble = [&](const char* prop, double* out) -> bool {
    napi_value v = nullptr;
    double d = 0.0;
    if (napi_get_named_property(env, argv[0], prop, &v) != napi_ok || !v ||
        napi_get_value_double(env, v, &d) != napi_ok || !std::isfinite(d) || d < 0.0) {
      return false;
    }
    *out = d;
    return true;
  };

  if (op.action == "drag") {
    if (!readRequiredFiniteNonNegDouble("fromX", &op.fromX) ||
        !readRequiredFiniteNonNegDouble("fromY", &op.fromY) ||
        !readRequiredFiniteNonNegDouble("toX", &op.toX) ||
        !readRequiredFiniteNonNegDouble("toY", &op.toY)) {
      return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "drag requires non-negative finite fromX, fromY, toX, toY."));
    }
    napi_value durVal = nullptr;
    int32_t dMs = 320;
    if (napi_get_named_property(env, argv[0], "durationMs", &durVal) == napi_ok &&
        napi_get_value_int32(env, durVal, &dMs) == napi_ok) {
      op.durationMs = std::clamp(dMs, 80, 3000);
    }
    napi_value stepsVal = nullptr;
    int32_t st = 8;
    if (napi_get_named_property(env, argv[0], "steps", &stepsVal) == napi_ok &&
        napi_get_value_int32(env, stepsVal, &st) == napi_ok) {
      op.steps = std::clamp(st, 2, 30);
    }
  } else {
    if (!readRequiredFiniteNonNegDouble("x", &op.x) ||
        !readRequiredFiniteNonNegDouble("y", &op.y)) {
      return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "click/double_click/right_click requires non-negative finite x and y."));
    }
  }

  std::string clickDeliveryRaw;
  if (ReadJsOptionalStringProp(env, argv[0], "clickDelivery", &clickDeliveryRaw) && !clickDeliveryRaw.empty()) {
    if (op.action != "click") {
      return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "clickDelivery is only supported when action is 'click'."));
    }
    if (clickDeliveryRaw != "standard" && clickDeliveryRaw != "non_activating") {
      return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "clickDelivery must be 'standard' or 'non_activating'."));
    }
    op.clickDelivery = clickDeliveryRaw;
  }

  int32_t timeoutMs = 2500;
  napi_value timeoutVal = nullptr;
  if (napi_get_named_property(env, argv[0], "timeoutMs", &timeoutVal) == napi_ok &&
      napi_get_value_int32(env, timeoutVal, &timeoutMs) == napi_ok) {
    timeoutMs = std::clamp(timeoutMs, 200, 5000);
  }
  if (op.action == "drag") {
    timeoutMs = std::max(timeoutMs, std::min(5000, op.durationMs + 800));
  }

  int64_t parsedSeq = -1;
  int64_t parsedGen = 0;
  napi_value baseSeqVal = nullptr;
  napi_value baseGenVal = nullptr;
  if (napi_get_named_property(env, argv[0], "baselineSignalSeq", &baseSeqVal) != napi_ok ||
      napi_get_value_int64(env, baseSeqVal, &parsedSeq) != napi_ok || parsedSeq < 0 ||
      napi_get_named_property(env, argv[0], "baselineMonitorGen", &baseGenVal) != napi_ok ||
      napi_get_value_int64(env, baseGenVal, &parsedGen) != napi_ok || parsedGen <= 0) {
    return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "takeover_signal_evidence_inconsistent", "performScopedWindowCoordAction requires valid baselineSignalSeq and baselineMonitorGen."));
  }
  op.baselineSignalSeq = static_cast<uint64_t>(parsedSeq);
  op.baselineMonitorGen = static_cast<uint64_t>(parsedGen);

  {
    std::lock_guard<std::mutex> rlk(gTakeoverResolveMutex);
    const uint64_t curWatchGen = gActiveWatchGen.load(std::memory_order_acquire);
    const uint64_t curProd = gProducerState.load(std::memory_order_acquire);
    const uint64_t curProdSeq = (UnpackGen(curProd) == curWatchGen) ? UnpackSeq(curProd) : 0;
    const uint64_t maxKnownSeq = (gResolvedActiveGen == curWatchGen) ? std::max(gResolvedLatestSeq, curProdSeq) : curProdSeq;
    if (op.baselineMonitorGen != curWatchGen || op.baselineSignalSeq > maxKnownSeq) {
      return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "takeover_signal_evidence_inconsistent", "performScopedWindowCoordAction baseline watch generation or signal cursor is inconsistent."));
    }
  }

  // Pre-build all NSEvent -> CGEventRef objects strictly on the main thread (AppKit thread safety!)
  const double primaryDisplayHeight = static_cast<double>(CGDisplayBounds(CGMainDisplayID()).size.height);
  if (!std::isfinite(primaryDisplayHeight) || primaryDisplayHeight <= 0.0) {
    return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "display_metrics_unavailable", "Unable to read primary macOS display height."));
  }
  auto prebuilt = std::make_shared<std::vector<ScopedCoordEventItem>>();
  auto pushItem = [&](NSEventType evType, double lx, double ly, int32_t clickCount, int32_t sleepAfterMs,
                      bool marksDown, bool marksUp, bool isDragStep, bool withAbortUp, int32_t gestureEvNum) -> bool {
    ScopedCoordEventItem item;
    item.event = BuildPublicWindowMouseCgEventOnMainThread(op.windowNumber, evType, lx, ly, primaryDisplayHeight, clickCount, gestureEvNum);
    if (!item.event) return false;
    if (withAbortUp) {
      const NSEventType upType = (evType == NSEventTypeRightMouseDown) ? NSEventTypeRightMouseUp : NSEventTypeLeftMouseUp;
      item.abortReleaseUpEvent = BuildPublicWindowMouseCgEventOnMainThread(op.windowNumber, upType, lx, ly, primaryDisplayHeight, 1, gestureEvNum);
      if (!item.abortReleaseUpEvent) return false;
    }
    item.sleepAfterMs = sleepAfterMs;
    item.marksButtonDown = marksDown;
    item.marksButtonUp = marksUp;
    item.isDragStep = isDragStep;
    prebuilt->push_back(std::move(item));
    return true;
  };

  bool buildOk = false;
  const int32_t gestureEvNum = gScopedCoordEventCounter.fetch_add(1, std::memory_order_relaxed);
  if (op.action == "click") {
    const bool nonActivating = (op.clickDelivery == "non_activating");
    // Standard click uses clickCount=1 (required by Blink/WebKit DOM click synthesis).
    // Opt-in non_activating click uses clickCount=0 on leftMouseDown (mods=0) to bypass AppKit's
    // acceptsFirstMouse==NO first-click suppression on native/SwiftUI/Metal/AVLayer views without
    // injecting Command/metaKey side effects or stealing window focus.
    const int32_t downClickCount = nonActivating ? 0 : 1;
    op.coordDeliveryProfile = nonActivating ? "non_activating_click" : "standard";
    buildOk =
        pushItem(NSEventTypeLeftMouseDown, op.x, op.y, downClickCount, 18, true, false, false, true, gestureEvNum) &&
        pushItem(NSEventTypeLeftMouseUp, op.x, op.y, 1, 0, false, true, false, false, gestureEvNum);
  } else if (op.action == "double_click") {
    const int32_t secondGestureEvNum = gScopedCoordEventCounter.fetch_add(1, std::memory_order_relaxed);
    op.coordDeliveryProfile = "standard";
    buildOk =
        pushItem(NSEventTypeLeftMouseDown, op.x, op.y, 1, 16, true, false, false, true, gestureEvNum) &&
        pushItem(NSEventTypeLeftMouseUp, op.x, op.y, 1, 24, false, true, false, false, gestureEvNum) &&
        pushItem(NSEventTypeLeftMouseDown, op.x, op.y, 2, 16, true, false, false, true, secondGestureEvNum) &&
        pushItem(NSEventTypeLeftMouseUp, op.x, op.y, 2, 0, false, true, false, false, secondGestureEvNum);
  } else if (op.action == "right_click") {
    op.coordDeliveryProfile = "standard";
    buildOk =
        pushItem(NSEventTypeRightMouseDown, op.x, op.y, 1, 18, true, false, false, true, gestureEvNum) &&
        pushItem(NSEventTypeRightMouseUp, op.x, op.y, 1, 0, false, true, false, false, gestureEvNum);
  } else if (op.action == "drag") {
    // Generalized macOS background drag: clickCount=0 on leftMouseDown (mods=0) bypasses AppKit's
    // acceptsFirstMouse==NO drop on MTKView/AVSampleBufferDisplayLayer/SwiftUI DragGesture/NSTextView/WKWebView
    // while clickCount=1 on dragged/up + consistent gesture eventNumber preserves full pointer/mouse drag
    // streams on Chromium/Electron and AppKit NSControl sliders with zero Command/metaKey side effects.
    op.coordDeliveryProfile = "first_mouse_drag";
    const int32_t stepSleepMs = std::clamp(op.durationMs / (op.steps + 1), 8, 120);
    buildOk = pushItem(NSEventTypeLeftMouseDown, op.fromX, op.fromY, 0, stepSleepMs, true, false, false, true, gestureEvNum);
    double prevX = op.fromX;
    double prevY = op.fromY;
    for (int32_t i = 1; buildOk && i <= op.steps; ++i) {
      const double f = static_cast<double>(i) / static_cast<double>(op.steps);
      const double ix = op.fromX + (op.toX - op.fromX) * f;
      const double iy = op.fromY + (op.toY - op.fromY) * f;
      buildOk = pushItem(NSEventTypeLeftMouseDragged, ix, iy, 1, stepSleepMs, false, false, true, true, gestureEvNum);
      if (buildOk && !prebuilt->empty() && prebuilt->back().event) {
        CGEventSetIntegerValueField(prebuilt->back().event.ref, kCGMouseEventDeltaX, static_cast<int64_t>(std::llround(ix - prevX)));
        CGEventSetIntegerValueField(prebuilt->back().event.ref, kCGMouseEventDeltaY, static_cast<int64_t>(std::llround(iy - prevY)));
      }
      prevX = ix;
      prevY = iy;
    }
    if (buildOk) {
      buildOk = pushItem(NSEventTypeLeftMouseUp, op.toX, op.toY, 1, 0, false, true, false, false, gestureEvNum);
    }
  }
  if (!buildOk || prebuilt->empty()) {
    return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "coord_event_build_failed", "Failed to build window-local macOS mouse events."));
  }
  op.prebuiltEvents = std::move(prebuilt);

  op.deadlineMs = NowMs() + timeoutMs;
  op.expectedEmergencySeq = gGlobalEmergencySeq.load(std::memory_order_acquire);
  InstallMainThreadFocusObserverIfNeeded();
  RefreshMainThreadFocusSnapshot(false, 0);

  auto preState = std::make_shared<ScopedDirectUiOpState>();
  {
    std::lock_guard<std::mutex> slk(gScopedDirectUiMutex);
    if (gCancelledScopedOpIds.count(op.operationId) > 0 ||
        gGlobalEmergencySeq.load(std::memory_order_acquire) != op.expectedEmergencySeq) {
      return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "cancelled", "Scoped coordinate action cancelled prior to enqueue."));
    }
    if (gScopedActiveTargetKeys.count(op.targetKey) > 0) {
      return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "target_window_conflict", "Target window already has an active concurrent independent operation."));
    }
    gScopedActiveTargetKeys.insert(op.targetKey);
    gScopedDirectUiStates[op.operationId] = preState;
  }
  op.preRegisteredState = preState;

  return ScheduleDedicatedAsyncWork<ScopedWindowCoordResult>(
      env,
      "computer_use_perform_scoped_window_coord_action",
      [op](uint64_t) -> ScopedWindowCoordResult {
        return RunScopedWindowCoordActionWorker(op);
      },
      ScopedWindowCoordResultToJs);
}

// ---------------------------------------------------------------------------
// Generalized Independent Window-Scoped Keyboard Input (macOS Public NSEvent -> CGEventPostToPid)
// ---------------------------------------------------------------------------
// Uses +[NSEvent keyEventWithType:... windowNumber:] -> CGEventCreateCopy + CGEventKeyboardSetUnicodeString
// built strictly on the main thread, then posted via CGEventPostToPid on a dedicated GCD worker thread.
// NEVER posts to kCGHIDEventTap (human cursor/keyboard/modifier flags stay 100% untouched).
// Enforces same-PID mutual exclusion, same-PID human foreground yield, and background AX secure-field guard.

bool IsAllowedScopedKeyboardActionName(const std::string& action) {
  return action == "type" || action == "press_key";
}

struct ScopedKeyEventItem {
  ScopedCFRef<CGEventRef> event;
  ScopedCFRef<CGEventRef> abortKeyUpEvent;
  int32_t sleepAfterMs = 0;
  bool isPreClickEvent = false;
  bool isFirstKeyEvent = false;
  bool countsChar = false;
  bool marksMouseDown = false;
  bool marksMouseUp = false;
  bool marksKeyDown = false;
  bool marksKeyUp = false;
  bool marksModDown = false;
  bool marksModUp = false;
};

struct ScopedWindowKeyboardActionArgs {
  std::string operationId;
  std::string targetKey;
  int32_t pid = 0;
  int64_t windowNumber = 0;
  std::string action;  // "type" | "press_key"
  bool hasClickPoint = false;
  double clickX = 0.0;
  double clickY = 0.0;
  int32_t keyCode = -1;
  uint32_t modifierMask = 0;
  std::string shortcutRouting;
  std::string shortcutBackgroundLimitation;
  int64_t deadlineMs = 0;
  uint64_t expectedEmergencySeq = 0;
  uint64_t baselineSignalSeq = 0;
  uint64_t baselineMonitorGen = 0;
  std::shared_ptr<ScopedDirectUiOpState> preRegisteredState;
  std::shared_ptr<std::vector<ScopedKeyEventItem>> prebuiltEvents;
  std::shared_ptr<std::vector<ScopedCFRef<CGEventRef>>> modReleaseEvents;
  std::shared_ptr<ScopedCFRef<CGEventRef>> preClickAbortUpEvent;
};

struct ScopedWindowKeyboardResult {
  bool ok = false;
  std::string errorCode;
  std::string error;
  bool dispatched = false;
  bool sideEffectPossible = false;
  bool retrySafe = true;
  std::string outcomeState;
  std::string deliveryChannel = "macos_nsevent_key_post_to_pid";
  std::string action;
  std::string shortcutRouting;
  std::string shortcutBackgroundLimitation;
  std::string diagnosticStage;
  std::string diagnosticAxError;
  bool windowWasFrontmost = false;
  bool focusStolenByTarget = false;
  int32_t charsDispatched = 0;
  bool keyboardInterrupted = false;
  bool keysReleased = true;
  bool modifiersReleased = true;
  bool hasPointerObservation = false;
  bool ptrObservationValid = false;
  bool ptrWindowComplete = false;
  uint64_t ptrExternalMouseEvents = 0;
  uint64_t ptrOwnMouseEchoEvents = 0;
  uint64_t ptrControlEpochDelta = 0;
  double ptrNetCursorDisplacement = 0.0;
  std::vector<std::string> ptrInvalidReasons;
  bool hasWorkerTiming = false;
  uint64_t workerEnterNs = 0;
  uint64_t workerDispatchStartNs = 0;
  uint64_t workerDispatchEndNs = 0;
  uint64_t workerExitNs = 0;
  bool hasPointerAnchor = false;
  bool anchorVisibleOnScreen = false;
  std::string anchorVisibilityReason;
  double anchorScreenX = 0.0;
  double anchorScreenY = 0.0;
};

ScopedWindowKeyboardResult MakeScopedKeyboardPreError(
    const std::string& code,
    const std::string& msg,
    const std::string& action,
    const std::string& diagStage = "",
    const std::string& diagAxError = "") {
  ScopedWindowKeyboardResult r;
  r.ok = false;
  r.errorCode = code;
  r.error = msg;
  r.dispatched = false;
  r.sideEffectPossible = false;
  r.retrySafe = true;
  r.outcomeState = "rejected_before_dispatch";
  r.action = action;
  r.diagnosticStage = diagStage;
  r.diagnosticAxError = diagAxError;
  r.hasPointerObservation = true;
  r.ptrObservationValid = false;
  r.ptrWindowComplete = false;
  r.ptrInvalidReasons.push_back("window_incomplete");
  return r;
}

ScopedCFRef<CGEventRef> BuildPublicWindowKeyCgEventOnMainThread(
    int64_t windowNumber,
    NSEventType evType,
    uint16_t keyCode,
    NSString* chars,
    NSString* charsNoMod,
    NSEventModifierFlags nsMods,
    CGEventFlags cgFlags,
    const UniChar* utf16Units,
    size_t utf16Len) {
  @autoreleasepool {
    const NSTimeInterval ts = [[NSProcessInfo processInfo] systemUptime];
    NSEvent* nsEv = [NSEvent keyEventWithType:evType
                                     location:NSZeroPoint
                                modifierFlags:nsMods
                                    timestamp:ts
                                 windowNumber:static_cast<NSInteger>(windowNumber)
                                      context:nil
                                   characters:(chars ?: @"")
                  charactersIgnoringModifiers:(charsNoMod ?: @"")
                                    isARepeat:NO
                                      keyCode:keyCode];
    if (!nsEv) return ScopedCFRef<CGEventRef>(nullptr);
    CGEventRef rawCg = [nsEv CGEvent];
    if (!rawCg) return ScopedCFRef<CGEventRef>(nullptr);
    CGEventRef copied = CGEventCreateCopy(rawCg);
    if (!copied) return ScopedCFRef<CGEventRef>(nullptr);
    if (utf16Units != nullptr && utf16Len > 0) {
      CGEventKeyboardSetUnicodeString(copied, static_cast<UniCharCount>(utf16Len), utf16Units);
    }
    CGEventSetFlags(copied, cgFlags);
    CGEventSetIntegerValueField(copied, kCGEventSourceUserData, gEventMagic);
    return ScopedCFRef<CGEventRef>(copied);
  }
}

void ResolveKeyStringsForMacKeyCode(uint16_t keyCode, uint32_t modMask, NSString** outChars, NSString** outCharsNoMod) {
  NSString* base = @"";
  NSString* shifted = nil;
  switch (keyCode) {
    case 0x00: base = @"a"; break;
    case 0x01: base = @"s"; break;
    case 0x02: base = @"d"; break;
    case 0x03: base = @"f"; break;
    case 0x04: base = @"h"; break;
    case 0x05: base = @"g"; break;
    case 0x06: base = @"z"; break;
    case 0x07: base = @"x"; break;
    case 0x08: base = @"c"; break;
    case 0x09: base = @"v"; break;
    case 0x0b: base = @"b"; break;
    case 0x0c: base = @"q"; break;
    case 0x0d: base = @"w"; break;
    case 0x0e: base = @"e"; break;
    case 0x0f: base = @"r"; break;
    case 0x10: base = @"y"; break;
    case 0x11: base = @"t"; break;
    case 0x12: base = @"1"; shifted = @"!"; break;
    case 0x13: base = @"2"; shifted = @"@"; break;
    case 0x14: base = @"3"; shifted = @"#"; break;
    case 0x15: base = @"4"; shifted = @"$"; break;
    case 0x16: base = @"6"; shifted = @"^"; break;
    case 0x17: base = @"5"; shifted = @"%"; break;
    case 0x18: base = @"="; shifted = @"+"; break;
    case 0x19: base = @"9"; shifted = @"("; break;
    case 0x1a: base = @"7"; shifted = @"&"; break;
    case 0x1b: base = @"-"; shifted = @"_"; break;
    case 0x1c: base = @"8"; shifted = @"*"; break;
    case 0x1d: base = @"0"; shifted = @")"; break;
    case 0x1e: base = @"]"; shifted = @"}"; break;
    case 0x1f: base = @"o"; break;
    case 0x20: base = @"u"; break;
    case 0x21: base = @"["; shifted = @"{"; break;
    case 0x22: base = @"i"; break;
    case 0x23: base = @"p"; break;
    case 0x24: base = @"\r"; break;
    case 0x25: base = @"l"; break;
    case 0x26: base = @"j"; break;
    case 0x27: base = @"'"; shifted = @"\""; break;
    case 0x28: base = @"k"; break;
    case 0x29: base = @";"; shifted = @":"; break;
    case 0x2a: base = @"\\"; shifted = @"|"; break;
    case 0x2b: base = @","; shifted = @"<"; break;
    case 0x2c: base = @"/"; shifted = @"?"; break;
    case 0x2d: base = @"n"; break;
    case 0x2e: base = @"m"; break;
    case 0x2f: base = @"."; shifted = @">"; break;
    case 0x30: base = @"\t"; break;
    case 0x31: base = @" "; break;
    case 0x32: base = @"`"; shifted = @"~"; break;
    case 0x33: base = @"\x7f"; break;  // Backspace / Delete
    case 0x35: base = @"\x1b"; break;  // Escape
    case 0x73: { unichar u = NSHomeFunctionKey; base = [NSString stringWithCharacters:&u length:1]; break; }
    case 0x74: { unichar u = NSPageUpFunctionKey; base = [NSString stringWithCharacters:&u length:1]; break; }
    case 0x75: { unichar u = NSDeleteFunctionKey; base = [NSString stringWithCharacters:&u length:1]; break; }
    case 0x77: { unichar u = NSEndFunctionKey; base = [NSString stringWithCharacters:&u length:1]; break; }
    case 0x79: { unichar u = NSPageDownFunctionKey; base = [NSString stringWithCharacters:&u length:1]; break; }
    case 0x7b: { unichar u = NSLeftArrowFunctionKey; base = [NSString stringWithCharacters:&u length:1]; break; }
    case 0x7c: { unichar u = NSRightArrowFunctionKey; base = [NSString stringWithCharacters:&u length:1]; break; }
    case 0x7d: { unichar u = NSDownArrowFunctionKey; base = [NSString stringWithCharacters:&u length:1]; break; }
    case 0x7e: { unichar u = NSUpArrowFunctionKey; base = [NSString stringWithCharacters:&u length:1]; break; }
    default: base = @""; break;
  }
  NSString* eff = base;
  if ((modMask & kModShift) != 0 && base.length == 1) {
    if (shifted != nil) {
      eff = shifted;
    } else {
      eff = [base uppercaseString];
    }
  }
  if (outChars) *outChars = eff;
  if (outCharsNoMod) *outCharsNoMod = base;
}

bool IsTargetFocusedElementSecureAx(AXUIElementRef targetAppEl, int64_t deadlineMs) {
  if (!targetAppEl) return false;
  ApplyAxRemainingTimeoutBounded(targetAppEl, deadlineMs, 0.15f);
  CFTypeRef rawFocused = nullptr;
  if (AXUIElementCopyAttributeValue(targetAppEl, kAXFocusedUIElementAttribute, &rawFocused) != kAXErrorSuccess || !rawFocused) {
    return false;
  }
  ScopedCFRef<AXUIElementRef> focusedEl(static_cast<AXUIElementRef>(rawFocused));
  ApplyAxRemainingTimeoutBounded(focusedEl.ref, deadlineMs, 0.15f);
  std::string role;
  std::string subrole;
  std::string roleDesc;
  CopyAxStringAttr(focusedEl.ref, kAXRoleAttribute, &role);
  CopyAxStringAttr(focusedEl.ref, kAXSubroleAttribute, &subrole);
  CopyAxStringAttr(focusedEl.ref, kAXRoleDescriptionAttribute, &roleDesc);
  return IsSensitiveAxElement(role, subrole, roleDesc);
}

ScopedWindowKeyboardResult RunScopedWindowKeyboardActionWorker(const ScopedWindowKeyboardActionArgs& op) {
  const uint64_t workerEnterNs = NowUptimeRawNs();
  const int64_t deadlineMs = op.deadlineMs;
  const uint64_t expectedEmergencySeq = op.expectedEmergencySeq;

  if (op.pid <= 0 || op.windowNumber <= 0) {
    return MakeScopedKeyboardPreError("invalid_arguments", "performScopedWindowKeyboardAction requires positive pid and windowNumber.", op.action);
  }
  if (op.pid == static_cast<int32_t>(getpid())) {
    return MakeScopedKeyboardPreError(
        "self_process_input_denied",
        "Independent keyboard input onto FlopsDesktop's own process is disabled.",
        op.action);
  }
  if (gGlobalEmergencySeq.load(std::memory_order_acquire) != expectedEmergencySeq) {
    return MakeScopedKeyboardPreError("cancelled", "Scoped keyboard action cancelled by global stop prior to execution.", op.action);
  }
  if (NowMs() >= deadlineMs) {
    return MakeScopedKeyboardPreError("operation_timeout", "Scoped keyboard action expired before execution.", op.action);
  }
  if (gCheckboxInFlight.load(std::memory_order_acquire)) {
    return MakeScopedKeyboardPreError("control_busy", "Exclusive direct UI operation is in progress.", op.action);
  }
  {
    std::unique_lock<std::mutex> injectProbe(gInjectMutex, std::try_to_lock);
    if (!injectProbe.owns_lock() || gInjectionActive.load(std::memory_order_acquire)) {
      return MakeScopedKeyboardPreError("control_busy", "Shared hardware input action is currently in progress.", op.action);
    }
  }
  if (gFaultListenerLost.load(std::memory_order_acquire) || !IsMonitorHealthyNow()) {
    return MakeScopedKeyboardPreError("input_listener_unavailable", "macOS physical input monitor is unavailable.", op.action);
  }
  if (!AXIsProcessTrusted()) {
    return MakeScopedKeyboardPreError("accessibility_denied", "macOS Accessibility permission is not granted.", op.action);
  }
  const SessionState preSess = QuerySessionState();
  if (!preSess.onConsole || preSess.screenLocked) {
    return MakeScopedKeyboardPreError("session_locked", "macOS GUI session is locked.", op.action);
  }
  if (QuerySecureEventInputEnabled()) {
    return MakeScopedKeyboardPreError("secure_input_active", "macOS Secure Event Input is active.", op.action);
  }
  std::string targetBundleId;
  std::string targetAppName;
  ResolveProcessIdentityThreadSafe(op.pid, &targetBundleId, &targetAppName);
  if (IsSensitiveMacosProcess(op.pid, targetBundleId, targetAppName)) {
    return MakeScopedKeyboardPreError(
        "sensitive_window_denied",
        "Refusing independent keyboard input on a sensitive system or password-manager window.",
        op.action);
  }
  if (!op.prebuiltEvents || op.prebuiltEvents->empty()) {
    return MakeScopedKeyboardPreError(
        "keyboard_event_build_failed",
        "Failed to pre-build window-scoped NSEvent/CGEvent keyboard sequence.",
        op.action);
  }

  std::shared_ptr<ScopedDirectUiOpState> scopedState = op.preRegisteredState;
  if (!scopedState) {
    return MakeScopedKeyboardPreError("cancelled", "Missing pre-registered scoped state.", op.action);
  }
  {
    std::lock_guard<std::mutex> slk(gScopedDirectUiMutex);
    if (gGlobalEmergencySeq.load(std::memory_order_acquire) != expectedEmergencySeq ||
        gCancelledScopedOpIds.count(op.operationId) > 0 ||
        scopedState->cancelRequested.load(std::memory_order_acquire) ||
        scopedState->phase.load(std::memory_order_acquire) == static_cast<int>(DirectDispatchPhase::AbortedBeforeDispatch)) {
      return MakeScopedKeyboardPreError("cancelled", "Scoped keyboard action was cancelled before worker execution.", op.action);
    }
    gScopedActiveOpsCount.fetch_add(1, std::memory_order_acq_rel);
  }
  struct ScopedKbdGuard {
    std::string opId;
    std::string targetKey;
    std::shared_ptr<ScopedDirectUiOpState> mine;
    ~ScopedKbdGuard() {
      gScopedActiveOpsCount.fetch_sub(1, std::memory_order_acq_rel);
      std::lock_guard<std::mutex> slk(gScopedDirectUiMutex);
      auto it = gScopedDirectUiStates.find(opId);
      if (it != gScopedDirectUiStates.end() && it->second == mine) {
        gScopedDirectUiStates.erase(it);
      }
      gScopedActiveTargetKeys.erase(targetKey);
      for (auto wit = gScopedActiveRealWindows.begin(); wit != gScopedActiveRealWindows.end();) {
        if (wit->opId == opId) {
          if (wit->axWin) CFRelease(wit->axWin);
          wit = gScopedActiveRealWindows.erase(wit);
        } else {
          ++wit;
        }
      }
    }
  } guard{op.operationId, op.targetKey, scopedState};

  auto checkPreAbort = [&](ScopedWindowKeyboardResult* outErr) -> bool {
    if (gFaultListenerLost.load(std::memory_order_acquire) || !IsMonitorHealthyNow()) {
      *outErr = MakeScopedKeyboardPreError("input_listener_unavailable", "macOS input monitor faulted before dispatch.", op.action);
      return true;
    }
    if (gGlobalEmergencySeq.load(std::memory_order_acquire) != expectedEmergencySeq ||
        scopedState->cancelRequested.load(std::memory_order_acquire) ||
        scopedState->phase.load(std::memory_order_acquire) == static_cast<int>(DirectDispatchPhase::AbortedBeforeDispatch)) {
      *outErr = MakeScopedKeyboardPreError("cancelled", "Scoped keyboard action cancelled before dispatch.", op.action);
      return true;
    }
    const SessionState sess = QuerySessionState();
    if (!sess.onConsole || sess.screenLocked) {
      *outErr = MakeScopedKeyboardPreError("session_locked", "macOS GUI session became locked before dispatch.", op.action);
      return true;
    }
    if (QuerySecureEventInputEnabled()) {
      *outErr = MakeScopedKeyboardPreError("secure_input_active", "macOS Secure Event Input became active before dispatch.", op.action);
      return true;
    }
    if (NowMs() >= deadlineMs) {
      *outErr = MakeScopedKeyboardPreError("operation_timeout", "Scoped keyboard action timed out before dispatch.", op.action);
      return true;
    }
    return false;
  };

  // 1. Register same-PID keyboard mutex (AppKit routes keyDown at PID level!) & verify live bounds
  {
    std::lock_guard<std::mutex> slk(gScopedDirectUiMutex);
    for (const auto& active : gScopedActiveRealWindows) {
      if ((active.windowId > 0 && active.windowId == op.windowNumber) ||
          (active.pid > 0 && active.pid == op.pid)) {
        return MakeScopedKeyboardPreError(
            "target_window_conflict",
            "Target process already has an active concurrent independent operation; macOS keyboard routing requires per-PID exclusion.",
            op.action);
      }
    }
    gScopedActiveRealWindows.push_back({op.operationId, nullptr, op.windowNumber, op.pid, true});
  }

  CGRect liveBounds = CGRectZero;
  if (!QueryExactCgWindowBoundsForPid(op.pid, op.windowNumber, &liveBounds) ||
      liveBounds.size.width < 20.0 || liveBounds.size.height < 20.0) {
    return MakeScopedKeyboardPreError(
        "target_not_found",
        "Bound macOS window no longer exists or is minimized/too small for keyboard input.",
        op.action);
  }
  if (op.hasClickPoint) {
    if (!std::isfinite(op.clickX) || !std::isfinite(op.clickY) ||
        op.clickX < 0.0 || op.clickY < 0.0 ||
        op.clickX >= liveBounds.size.width || op.clickY >= liveBounds.size.height) {
      return MakeScopedKeyboardPreError(
          "out_of_bounds",
          "Optional click coordinates for keyboard action fall outside live window bounds; re-observe the window.",
          op.action);
    }
  }

  ScopedWindowKeyboardResult abortRes;
  if (checkPreAbort(&abortRes)) return abortRes;

  // 2. Verify unconsumed critical takeover signals (real physical input ONLY; passive viewing of THIS window is allowed)
  const ScopedSignalCheckOutcome sigCheck = CheckUnconsumedTakeoverSignalsForScopedOp(
      op.pid, op.windowNumber, op.baselineSignalSeq, op.baselineMonitorGen, false);
  if (!sigCheck.ok) {
    return MakeScopedKeyboardPreError(sigCheck.errorCode, sigCheck.error, op.action, sigCheck.diagStage, sigCheck.diagAxError);
  }

  ScopedCFRef<AXUIElementRef> targetAppEl(AXUIElementCreateApplication(static_cast<pid_t>(op.pid)));
  const ThreadSafeFocusedWindowInfo fgInfo = QueryFocusedWindowThreadSafe(
      deadlineMs, targetAppEl.ref, op.pid, nullptr);
  if (!fgInfo.valid || fgInfo.pid <= 0) {
    return MakeScopedKeyboardPreError(
        "foreground_window_unavailable",
        "Unable to verify live focused window before independent keyboard dispatch.",
        op.action,
        "native_worker_focused_app",
        fgInfo.diagCode);
  }
  // Because macOS AppKit routes CGEventPostToPid keyDown to the target PID's key/active window:
  // - If THIS exact bound window is frontmost (passive viewing, 0 physical input), allow typing into it.
  // - If a DIFFERENT (sibling) window of the same PID is focused, or window identity cannot be disambiguated,
  //   refuse with same_pid_keyboard_window_ambiguous so keystrokes cannot leak to another window!
  bool windowWasFrontmost = false;
  if (fgInfo.pid == op.pid) {
    if (fgInfo.windowId > 0 && fgInfo.windowId == op.windowNumber) {
      windowWasFrontmost = true;
    } else {
      const std::string focusDiag = !fgInfo.diagCode.empty()
          ? fgInfo.diagCode
          : (fgInfo.windowId > 0 ? "sibling_window_focused" : "ambiguous_same_pid");
      return MakeScopedKeyboardPreError(
          "same_pid_keyboard_window_ambiguous",
          "Another window of the same application is currently focused; refusing independent keyboard input to avoid cross-window keystroke routing.",
          op.action,
          "native_worker_focused_app",
          focusDiag);
    }
  }

  // 3. Background password / secure text field guard via AXFocusedUIElement (when no pre-click moves focus away)
  if (!op.hasClickPoint && IsTargetFocusedElementSecureAx(targetAppEl.ref, deadlineMs)) {
    return MakeScopedKeyboardPreError(
        "secure_field_denied",
        "Focused target control is a secure/password field; refusing independent keyboard input.",
        op.action);
  }

  // Re-check takeover signals right before atomic commit
  const ScopedSignalCheckOutcome finalSigCheck = CheckUnconsumedTakeoverSignalsForScopedOp(
      op.pid, op.windowNumber, sigCheck.checkedSeq, op.baselineMonitorGen, false);
  if (!finalSigCheck.ok) {
    return MakeScopedKeyboardPreError(finalSigCheck.errorCode, finalSigCheck.error, op.action, finalSigCheck.diagStage, finalSigCheck.diagAxError);
  }
  uint64_t midCheckedSeq = finalSigCheck.checkedSeq;

  if (checkPreAbort(&abortRes)) return abortRes;
  if ((deadlineMs - NowMs()) <= 50) {
    return MakeScopedKeyboardPreError("operation_timeout", "Insufficient remaining time budget before keyboard dispatch.", op.action);
  }

  // Compute live visual pointer anchor (click point if provided, else window center)
  const double anchorScreenX = liveBounds.origin.x + (op.hasClickPoint ? op.clickX : (liveBounds.size.width / 2.0));
  const double anchorScreenY = liveBounds.origin.y + (op.hasClickPoint ? op.clickY : (liveBounds.size.height / 2.0));
  bool anchorVisible = false;
  std::string anchorReason = "bounds_unavailable";
  {
    const auto zSnap = SnapshotOnScreenLayer0Windows();
    const TargetPointVisibility vis = EvaluateTargetPointVisibility(
        zSnap, op.pid, op.windowNumber, anchorScreenX, anchorScreenY);
    anchorVisible = vis.visibleOnScreen;
    anchorReason = vis.visibilityReason;
  }

  // 4. Atomic PreDispatch -> Dispatched commit
  {
    int expectedPhase = static_cast<int>(DirectDispatchPhase::PreDispatch);
    if (!scopedState->phase.compare_exchange_strong(
            expectedPhase, static_cast<int>(DirectDispatchPhase::Dispatched), std::memory_order_acq_rel)) {
      return MakeScopedKeyboardPreError("cancelled", "Scoped keyboard action cancelled at dispatch boundary.", op.action);
    }
  }

  // Pointer observation pre-snapshot
  const bool obsPreAxTrusted = AXIsProcessTrusted();
  const bool obsPreFault = gFaultListenerLost.load(std::memory_order_acquire);
  const bool obsPreHealthy = IsMonitorHealthyNow();
  const uint64_t obsPreMonSeq = gMonitorLifecycleSeq.load(std::memory_order_acquire);
  const uint64_t obsPreExt = gExternalMouseEventCount.load(std::memory_order_acquire);
  const uint64_t obsPreOwn = gMouseOwnEchoCount.load(std::memory_order_acquire);
  const uint64_t obsPreEpoch = gControlEpoch.load(std::memory_order_acquire);
  double obsPreX = 0.0, obsPreY = 0.0;
  const bool obsPreCursorOk = TrySampleCursorLocationDirect(&obsPreX, &obsPreY);

  // 5. Post pre-built CGEvents strictly via CGEventPostToPid (NEVER kCGHIDEventTap!)
  const uint64_t dispatchStartNs = NowUptimeRawNs();
  bool mouseDownActive = false;
  bool keyDownActive = false;
  bool modDownActive = false;
  CGEventRef lastAbortKeyUp = nullptr;
  int32_t charsDispatched = 0;
  bool abortedMidDispatch = false;
  std::string midAbortCode;
  std::string midAbortError;
  std::string midAbortStage;
  std::string midAbortDiag;

  auto checkMidAbort = [&]() -> bool {
    if (gFaultListenerLost.load(std::memory_order_acquire) || !IsMonitorHealthyNow()) {
      midAbortCode = "input_listener_unavailable";
      midAbortError = "macOS input monitor faulted during keyboard action.";
      return true;
    }
    if (gGlobalEmergencySeq.load(std::memory_order_acquire) != expectedEmergencySeq ||
        scopedState->cancelRequested.load(std::memory_order_acquire)) {
      midAbortCode = "cancelled";
      midAbortError = "Scoped keyboard action cancelled during dispatch.";
      return true;
    }
    const SessionState sess = QuerySessionState();
    if (!sess.onConsole || sess.screenLocked) {
      midAbortCode = "session_locked";
      midAbortError = "macOS GUI session became locked during keyboard action.";
      return true;
    }
    if (QuerySecureEventInputEnabled()) {
      midAbortCode = "secure_input_active";
      midAbortError = "macOS Secure Event Input became active during keyboard action.";
      return true;
    }
    const ScopedSignalCheckOutcome midSig = CheckUnconsumedTakeoverSignalsForScopedOp(
        op.pid, op.windowNumber, midCheckedSeq, op.baselineMonitorGen, false);
    if (!midSig.ok) {
      midAbortCode = midSig.errorCode;
      midAbortError = midSig.error;
      midAbortStage = midSig.diagStage;
      midAbortDiag = midSig.diagAxError;
      return true;
    }
    midCheckedSeq = midSig.checkedSeq;
    if (NowMs() >= deadlineMs) {
      midAbortCode = "operation_timeout";
      midAbortError = "Scoped keyboard action timed out mid-dispatch.";
      return true;
    }
    return false;
  };

  auto releaseHeldInputs = [&]() {
    if (mouseDownActive && op.preClickAbortUpEvent && op.preClickAbortUpEvent->ref) {
      CGEventSetTimestamp(op.preClickAbortUpEvent->ref, NowUptimeRawNs());
      CGEventPostToPid(static_cast<pid_t>(op.pid), op.preClickAbortUpEvent->ref);
      mouseDownActive = false;
    }
    if (keyDownActive && lastAbortKeyUp != nullptr) {
      CGEventSetTimestamp(lastAbortKeyUp, NowUptimeRawNs());
      CGEventPostToPid(static_cast<pid_t>(op.pid), lastAbortKeyUp);
      keyDownActive = false;
    }
    if (modDownActive && op.modReleaseEvents) {
      for (const auto& relEv : *op.modReleaseEvents) {
        if (relEv.ref) {
          CGEventSetTimestamp(relEv.ref, NowUptimeRawNs());
          CGEventPostToPid(static_cast<pid_t>(op.pid), relEv.ref);
        }
      }
      modDownActive = false;
    }
  };

  const auto& events = *op.prebuiltEvents;
  for (size_t i = 0; i < events.size(); ++i) {
    const auto& item = events[i];
    if (i > 0 && checkMidAbort()) {
      abortedMidDispatch = true;
      releaseHeldInputs();
      break;
    }
    // After optional pre-click settles, verify target did not focus a password/secure field before typing first key!
    if (item.isFirstKeyEvent && op.hasClickPoint) {
      if (QuerySecureEventInputEnabled()) {
        abortedMidDispatch = true;
        midAbortCode = "secure_input_active";
        midAbortError = "macOS Secure Event Input became active after focus click; aborting before typing.";
        releaseHeldInputs();
        break;
      }
      if (IsTargetFocusedElementSecureAx(targetAppEl.ref, deadlineMs)) {
        abortedMidDispatch = true;
        midAbortCode = "secure_field_denied";
        midAbortError = "Clicked target control is a secure/password field; aborting before typing any character.";
        releaseHeldInputs();
        break;
      }
    }
    if (!item.event) {
      abortedMidDispatch = true;
      midAbortCode = "keyboard_event_build_failed";
      midAbortError = "Encountered null pre-built CGEvent during keyboard dispatch.";
      releaseHeldInputs();
      break;
    }
    CGEventSetTimestamp(item.event.ref, NowUptimeRawNs());
    CGEventPostToPid(static_cast<pid_t>(op.pid), item.event.ref);
    if (item.marksMouseDown) mouseDownActive = true;
    if (item.marksMouseUp) mouseDownActive = false;
    if (item.marksModDown) modDownActive = true;
    if (item.marksModUp) modDownActive = false;
    if (item.marksKeyDown) {
      keyDownActive = true;
      lastAbortKeyUp = item.abortKeyUpEvent.ref;
    }
    if (item.marksKeyUp) {
      keyDownActive = false;
      lastAbortKeyUp = nullptr;
    }
    if (item.countsChar) {
      charsDispatched += 1;
    }
    if (item.sleepAfterMs > 0) {
      int32_t remainMs = item.sleepAfterMs;
      while (remainMs > 0) {
        const int32_t chunk = std::min<int32_t>(remainMs, 10);
        usleep(static_cast<useconds_t>(chunk * 1000));
        remainMs -= chunk;
        if (checkMidAbort()) {
          abortedMidDispatch = true;
          releaseHeldInputs();
          break;
        }
      }
      if (abortedMidDispatch) break;
    }
  }
  if (mouseDownActive || keyDownActive || modDownActive) {
    releaseHeldInputs();
  }
  const uint64_t dispatchEndNs = NowUptimeRawNs();

  if (!abortedMidDispatch && (deadlineMs - NowMs()) > 40) {
    usleep(15000);
  }
  bool focusStolenByTarget = false;
  if (!windowWasFrontmost && fgInfo.valid && fgInfo.pid > 0 && fgInfo.pid != op.pid && (deadlineMs - NowMs()) > 20) {
    const int64_t fgCheckDeadline = std::min(deadlineMs, NowMs() + 120);
    const ThreadSafeFocusedWindowInfo postFg = QueryFocusedWindowThreadSafe(
        fgCheckDeadline, targetAppEl.ref, op.pid, nullptr);
    if (postFg.valid && postFg.pid == op.pid) {
      focusStolenByTarget = true;
    }
  }

  ScopedWindowKeyboardResult r;
  r.dispatched = true;
  r.sideEffectPossible = true;
  r.retrySafe = false;
  r.deliveryChannel = "macos_nsevent_key_post_to_pid";
  r.action = op.action;
  r.shortcutRouting = op.shortcutRouting;
  r.shortcutBackgroundLimitation = op.shortcutBackgroundLimitation;
  r.windowWasFrontmost = windowWasFrontmost;
  r.focusStolenByTarget = focusStolenByTarget;
  r.charsDispatched = charsDispatched;
  r.keyboardInterrupted = abortedMidDispatch;
  r.keysReleased = (!keyDownActive && !mouseDownActive);
  r.modifiersReleased = (!modDownActive);
  r.hasWorkerTiming = true;
  r.workerEnterNs = workerEnterNs;
  r.workerDispatchStartNs = dispatchStartNs;
  r.workerDispatchEndNs = dispatchEndNs;
  r.hasPointerAnchor = true;
  r.anchorVisibleOnScreen = anchorVisible;
  r.anchorVisibilityReason = anchorReason;
  r.anchorScreenX = anchorScreenX;
  r.anchorScreenY = anchorScreenY;

  if (abortedMidDispatch) {
    r.ok = false;
    r.errorCode = midAbortCode.empty() ? "cancelled" : midAbortCode;
    r.error = midAbortError.empty() ? "Scoped keyboard action aborted mid-dispatch." : midAbortError;
    r.outcomeState = "aborted_mid_dispatch";
    r.diagnosticStage = midAbortStage;
    r.diagnosticAxError = midAbortDiag;
  } else {
    r.ok = true;
    r.outcomeState = "dispatched_keyboard";
  }

  // Pointer observation post-snapshot (proves zero human mouse disturbance!)
  const bool obsPostAxTrusted = AXIsProcessTrusted();
  const bool obsPostFault = gFaultListenerLost.load(std::memory_order_acquire);
  const bool obsPostHealthy = IsMonitorHealthyNow();
  const uint64_t obsPostMonSeq = gMonitorLifecycleSeq.load(std::memory_order_acquire);
  const uint64_t obsPostExt = gExternalMouseEventCount.load(std::memory_order_acquire);
  const uint64_t obsPostOwn = gMouseOwnEchoCount.load(std::memory_order_acquire);
  const uint64_t obsPostEpoch = gControlEpoch.load(std::memory_order_acquire);
  double obsPostX = 0.0, obsPostY = 0.0;
  const bool obsPostCursorOk = TrySampleCursorLocationDirect(&obsPostX, &obsPostY);
  const bool obsCancelled = (gGlobalEmergencySeq.load(std::memory_order_acquire) != expectedEmergencySeq ||
                             scopedState->cancelRequested.load(std::memory_order_acquire));

  std::vector<std::string> reasons;
  if (!obsPreAxTrusted || !obsPostAxTrusted) PushUniqueReason(&reasons, "permission_missing");
  if (obsPreFault || obsPostFault) PushUniqueReason(&reasons, "listener_faulted");
  if (!obsPreHealthy || !obsPostHealthy) PushUniqueReason(&reasons, "listener_unhealthy");
  if (obsPreMonSeq != obsPostMonSeq) PushUniqueReason(&reasons, "listener_interrupted_or_recovered");
  if (obsCancelled) PushUniqueReason(&reasons, "cancelled");
  if (!obsPreCursorOk) PushUniqueReason(&reasons, "pre_sample_unavailable");
  if (!obsPostCursorOk) PushUniqueReason(&reasons, "post_sample_unavailable");
  if (obsPostExt < obsPreExt || obsPostOwn < obsPreOwn || obsPostEpoch < obsPreEpoch) {
    PushUniqueReason(&reasons, "window_incomplete");
  }
  const double netDisp = (obsPreCursorOk && obsPostCursorOk) ? std::hypot(obsPostX - obsPreX, obsPostY - obsPreY) : -1.0;
  if (obsPreCursorOk && obsPostCursorOk && (!std::isfinite(netDisp) || netDisp < 0.0)) {
    PushUniqueReason(&reasons, "malformed_observation");
  }
  r.hasPointerObservation = true;
  if (reasons.empty()) {
    r.ptrObservationValid = true;
    r.ptrWindowComplete = true;
    r.ptrExternalMouseEvents = obsPostExt - obsPreExt;
    r.ptrOwnMouseEchoEvents = obsPostOwn - obsPreOwn;
    r.ptrControlEpochDelta = obsPostEpoch - obsPreEpoch;
    r.ptrNetCursorDisplacement = netDisp;
  } else {
    r.ptrObservationValid = false;
    r.ptrWindowComplete = false;
    r.ptrInvalidReasons = std::move(reasons);
  }
  r.workerExitNs = NowUptimeRawNs();
  return r;
}

napi_value ScopedWindowKeyboardResultToJs(napi_env env, const ScopedWindowKeyboardResult& r) {
  napi_value obj = r.ok ? MakeOkResult(env) : MakeErrorResult(env, r.errorCode, r.error);
  SetPropBool(env, obj, "dispatched", r.dispatched);
  if (r.dispatched) {
    napi_value nullVal;
    napi_get_null(env, &nullVal);
    napi_set_named_property(env, obj, "changed", nullVal);
  } else {
    SetPropBool(env, obj, "changed", false);
  }
  SetPropBool(env, obj, "sideEffectPossible", r.sideEffectPossible);
  SetPropBool(env, obj, "retrySafe", r.retrySafe);
  if (!r.outcomeState.empty()) SetPropString(env, obj, "outcomeState", r.outcomeState);
  if (!r.deliveryChannel.empty()) SetPropString(env, obj, "deliveryChannel", r.deliveryChannel);
  if (!r.action.empty()) SetPropString(env, obj, "action", r.action);
  if (!r.shortcutRouting.empty()) SetPropString(env, obj, "shortcutRouting", r.shortcutRouting);
  if (!r.shortcutBackgroundLimitation.empty()) SetPropString(env, obj, "shortcutBackgroundLimitation", r.shortcutBackgroundLimitation);
  if (!r.diagnosticStage.empty()) SetPropString(env, obj, "diagnosticStage", r.diagnosticStage);
  if (!r.diagnosticAxError.empty()) SetPropString(env, obj, "diagnosticAxError", r.diagnosticAxError);
  SetPropBool(env, obj, "windowWasFrontmost", r.windowWasFrontmost);
  SetPropBool(env, obj, "focusStolenByTarget", r.focusStolenByTarget);
  SetPropInt32(env, obj, "charsDispatched", r.charsDispatched);
  SetPropBool(env, obj, "keyboardInterrupted", r.keyboardInterrupted);
  SetPropBool(env, obj, "keysReleased", r.keysReleased);
  SetPropBool(env, obj, "modifiersReleased", r.modifiersReleased);

  napi_value po;
  napi_create_object(env, &po);
  SetPropInt32(env, po, "version", 1);
  SetPropBool(env, po, "observationValid", r.ptrObservationValid);
  SetPropBool(env, po, "windowComplete", r.ptrWindowComplete);
  napi_set_named_property(env, po, "invalidReasons", MakeStringArray(env, r.ptrInvalidReasons));
  if (r.ptrObservationValid) {
    SetPropInt64(env, po, "observedExternalMouseEvents", static_cast<int64_t>(r.ptrExternalMouseEvents));
    SetPropInt64(env, po, "observedOwnMouseEchoEvents", static_cast<int64_t>(r.ptrOwnMouseEchoEvents));
    SetPropInt64(env, po, "controlEpochDelta", static_cast<int64_t>(r.ptrControlEpochDelta));
    SetPropDouble(env, po, "netCursorDisplacement", r.ptrNetCursorDisplacement);
  } else {
    napi_value nullVal;
    napi_get_null(env, &nullVal);
    napi_set_named_property(env, po, "observedExternalMouseEvents", nullVal);
    napi_set_named_property(env, po, "observedOwnMouseEchoEvents", nullVal);
    napi_set_named_property(env, po, "controlEpochDelta", nullVal);
    napi_set_named_property(env, po, "netCursorDisplacement", nullVal);
  }
  napi_set_named_property(env, obj, "pointerObservation", po);

  if (r.hasWorkerTiming && r.workerEnterNs > 0 && r.workerExitNs >= r.workerEnterNs) {
    napi_value wt;
    napi_create_object(env, &wt);
    SetPropString(env, wt, "clockSource", "darwin_clock_uptime_raw_ns");
    SetPropString(env, wt, "enterNs", std::to_string(r.workerEnterNs));
    SetPropString(env, wt, "exitNs", std::to_string(r.workerExitNs));
    if (r.workerDispatchStartNs > 0) SetPropString(env, wt, "dispatchStartNs", std::to_string(r.workerDispatchStartNs));
    if (r.workerDispatchEndNs > 0) SetPropString(env, wt, "dispatchEndNs", std::to_string(r.workerDispatchEndNs));
    napi_set_named_property(env, obj, "workerTiming", wt);
  }
  if (r.hasPointerAnchor) {
    napi_value pa;
    napi_create_object(env, &pa);
    SetPropBool(env, pa, "visibleOnScreen", r.anchorVisibleOnScreen);
    SetPropString(env, pa, "visibilityReason", r.anchorVisibilityReason);
    if (r.anchorVisibleOnScreen) {
      SetPropDouble(env, pa, "screenX", r.anchorScreenX);
      SetPropDouble(env, pa, "screenY", r.anchorScreenY);
    }
    napi_set_named_property(env, obj, "pointerAnchor", pa);
  }
  return obj;
}

napi_value PerformScopedWindowKeyboardActionApi(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 1) {
    return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "performScopedWindowKeyboardAction requires an options object."));
  }
  napi_valuetype vt = napi_undefined;
  napi_typeof(env, argv[0], &vt);
  if (vt != napi_object) {
    return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "performScopedWindowKeyboardAction argument must be an object."));
  }

  ScopedWindowKeyboardActionArgs op;
  napi_value pidVal = nullptr;
  if (napi_get_named_property(env, argv[0], "pid", &pidVal) != napi_ok ||
      napi_get_value_int32(env, pidVal, &op.pid) != napi_ok || op.pid <= 0) {
    return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "performScopedWindowKeyboardAction requires positive integer pid."));
  }
  if (op.pid == static_cast<int32_t>(getpid())) {
    return ResolvedPromise(
        env,
        MakeCheckboxSyncPreError(
            env,
            "self_process_input_denied",
            "Independent keyboard input onto FlopsDesktop's own process is disabled."));
  }
  napi_value winNumVal = nullptr;
  if (napi_get_named_property(env, argv[0], "windowNumber", &winNumVal) != napi_ok ||
      napi_get_value_int64(env, winNumVal, &op.windowNumber) != napi_ok || op.windowNumber <= 0) {
    return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "missing_target_identity", "performScopedWindowKeyboardAction requires positive windowNumber."));
  }
  if (!ReadJsOptionalStringProp(env, argv[0], "operationId", &op.operationId) ||
      !ReadJsOptionalStringProp(env, argv[0], "targetKey", &op.targetKey) ||
      !ReadJsOptionalStringProp(env, argv[0], "action", &op.action) ||
      op.operationId.empty() || op.targetKey.empty() || !IsAllowedScopedKeyboardActionName(op.action)) {
    return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "Invalid operationId, targetKey, or keyboard action name."));
  }

  // Optional paired click point (clickX, clickY) to position focus before typing/pressing key
  {
    napi_value xv = nullptr, yv = nullptr;
    napi_valuetype xvt = napi_undefined, yvt = napi_undefined;
    if (napi_get_named_property(env, argv[0], "x", &xv) == napi_ok && xv) napi_typeof(env, xv, &xvt);
    if (napi_get_named_property(env, argv[0], "y", &yv) == napi_ok && yv) napi_typeof(env, yv, &yvt);
    if (xvt == napi_number || yvt == napi_number) {
      double cx = 0.0, cy = 0.0;
      if (xvt != napi_number || yvt != napi_number ||
          napi_get_value_double(env, xv, &cx) != napi_ok || !std::isfinite(cx) || cx < 0.0 ||
          napi_get_value_double(env, yv, &cy) != napi_ok || !std::isfinite(cy) || cy < 0.0) {
        return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "Optional click coordinates x and y must both be non-negative finite numbers."));
      }
      op.hasClickPoint = true;
      op.clickX = cx;
      op.clickY = cy;
    }
  }

  std::string textUtf8;
  if (op.action == "type") {
    napi_value txtVal = nullptr;
    napi_valuetype tvt = napi_undefined;
    if (napi_get_named_property(env, argv[0], "text", &txtVal) != napi_ok || !txtVal ||
        napi_typeof(env, txtVal, &tvt) != napi_ok || tvt != napi_string) {
      return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "type requires a non-empty string text."));
    }
    size_t slen = 0;
    napi_get_value_string_utf8(env, txtVal, nullptr, 0, &slen);
    if (slen == 0) {
      return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "type requires a non-empty string text."));
    }
    if (slen > 8192) {
      return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "text_too_long", "type text exceeds maximum byte length."));
    }
    textUtf8.resize(slen);
    napi_get_value_string_utf8(env, txtVal, textUtf8.data(), slen + 1, &slen);
  } else {
    napi_value kcVal = nullptr;
    int32_t kc = -1;
    if (napi_get_named_property(env, argv[0], "keyCode", &kcVal) != napi_ok || !kcVal ||
        napi_get_value_int32(env, kcVal, &kc) != napi_ok || kc < 0 || kc > 255) {
      return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "press_key requires valid macOS keyCode (0..255)."));
    }
    op.keyCode = kc;
    napi_value mmVal = nullptr;
    uint32_t mm = 0;
    if (napi_get_named_property(env, argv[0], "modifierMask", &mmVal) == napi_ok && mmVal) {
      napi_get_value_uint32(env, mmVal, &mm);
    }
    op.modifierMask = mm & (kModShift | kModCtrl | kModAlt | kModCmd);
  }

  int32_t timeoutMs = 2500;
  napi_value timeoutVal = nullptr;
  if (napi_get_named_property(env, argv[0], "timeoutMs", &timeoutVal) == napi_ok &&
      napi_get_value_int32(env, timeoutVal, &timeoutMs) == napi_ok) {
    timeoutMs = std::clamp(timeoutMs, 200, 5000);
  }

  int64_t parsedSeq = -1;
  int64_t parsedGen = 0;
  napi_value baseSeqVal = nullptr;
  napi_value baseGenVal = nullptr;
  if (napi_get_named_property(env, argv[0], "baselineSignalSeq", &baseSeqVal) != napi_ok ||
      napi_get_value_int64(env, baseSeqVal, &parsedSeq) != napi_ok || parsedSeq < 0 ||
      napi_get_named_property(env, argv[0], "baselineMonitorGen", &baseGenVal) != napi_ok ||
      napi_get_value_int64(env, baseGenVal, &parsedGen) != napi_ok || parsedGen <= 0) {
    return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "takeover_signal_evidence_inconsistent", "performScopedWindowKeyboardAction requires valid baselineSignalSeq and baselineMonitorGen."));
  }
  op.baselineSignalSeq = static_cast<uint64_t>(parsedSeq);
  op.baselineMonitorGen = static_cast<uint64_t>(parsedGen);

  {
    std::lock_guard<std::mutex> rlk(gTakeoverResolveMutex);
    const uint64_t curWatchGen = gActiveWatchGen.load(std::memory_order_acquire);
    const uint64_t curProd = gProducerState.load(std::memory_order_acquire);
    const uint64_t curProdSeq = (UnpackGen(curProd) == curWatchGen) ? UnpackSeq(curProd) : 0;
    const uint64_t maxKnownSeq = (gResolvedActiveGen == curWatchGen) ? std::max(gResolvedLatestSeq, curProdSeq) : curProdSeq;
    if (op.baselineMonitorGen != curWatchGen || op.baselineSignalSeq > maxKnownSeq) {
      return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "takeover_signal_evidence_inconsistent", "performScopedWindowKeyboardAction baseline watch generation or signal cursor is inconsistent."));
    }
  }

  // Pre-build all NSEvent -> CGEventRef objects strictly on the main thread (AppKit thread safety!)
  auto prebuilt = std::make_shared<std::vector<ScopedKeyEventItem>>();
  auto modRel = std::make_shared<std::vector<ScopedCFRef<CGEventRef>>>();
  bool buildOk = true;

  if (op.hasClickPoint) {
    const double primaryDisplayHeight = static_cast<double>(CGDisplayBounds(CGMainDisplayID()).size.height);
    if (!std::isfinite(primaryDisplayHeight) || primaryDisplayHeight <= 0.0) {
      return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "display_metrics_unavailable", "Unable to read primary macOS display height."));
    }
    const int32_t preClickEvNum = gScopedCoordEventCounter.fetch_add(1, std::memory_order_relaxed);
    ScopedCFRef<CGEventRef> downEv = BuildPublicWindowMouseCgEventOnMainThread(
        op.windowNumber, NSEventTypeLeftMouseDown, op.clickX, op.clickY, primaryDisplayHeight, 1, preClickEvNum);
    ScopedCFRef<CGEventRef> upEv = BuildPublicWindowMouseCgEventOnMainThread(
        op.windowNumber, NSEventTypeLeftMouseUp, op.clickX, op.clickY, primaryDisplayHeight, 1, preClickEvNum);
    ScopedCFRef<CGEventRef> abortUpEv = BuildPublicWindowMouseCgEventOnMainThread(
        op.windowNumber, NSEventTypeLeftMouseUp, op.clickX, op.clickY, primaryDisplayHeight, 1, preClickEvNum);
    if (!downEv || !upEv || !abortUpEv) {
      return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "coord_event_build_failed", "Failed to build pre-click mouse events for keyboard action."));
    }
    op.preClickAbortUpEvent = std::make_shared<ScopedCFRef<CGEventRef>>(std::move(abortUpEv));
    ScopedKeyEventItem mDown;
    mDown.event = std::move(downEv);
    mDown.sleepAfterMs = 18;
    mDown.isPreClickEvent = true;
    mDown.marksMouseDown = true;
    prebuilt->push_back(std::move(mDown));

    ScopedKeyEventItem mUp;
    mUp.event = std::move(upEv);
    mUp.sleepAfterMs = 45;
    mUp.isPreClickEvent = true;
    mUp.marksMouseUp = true;
    prebuilt->push_back(std::move(mUp));
  }

  @autoreleasepool {
    if (op.action == "type") {
      NSString* nsText = [[NSString alloc] initWithBytes:textUtf8.data()
                                                  length:textUtf8.size()
                                                encoding:NSUTF8StringEncoding];
      if (!nsText || nsText.length == 0) {
        return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "invalid_arguments", "type text is not valid UTF-8."));
      }
      if (nsText.length > 2000) {
        return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "text_too_long", "type text exceeds max length of 2000 UTF-16 code units."));
      }
      bool firstKey = true;
      NSUInteger idx = 0;
      const NSUInteger totalLen = nsText.length;
      // Scale inter-key delay so long text fits cleanly inside bounded timeout without busy-flooding
      const int32_t perCharSleepMs = (totalLen > 120) ? 4 : 8;
      while (idx < totalLen && buildOk) {
        NSRange seqRange = [nsText rangeOfComposedCharacterSequenceAtIndex:idx];
        NSString* sub = [nsText substringWithRange:seqRange];
        idx = NSMaxRange(seqRange);
        if ([sub isEqualToString:@"\r\n"] || [sub isEqualToString:@"\n"] || [sub isEqualToString:@"\r"]) {
          ScopedCFRef<CGEventRef> kDown = BuildPublicWindowKeyCgEventOnMainThread(
              op.windowNumber, NSEventTypeKeyDown, 0x24, @"\r", @"\r", 0, 0, nullptr, 0);
          ScopedCFRef<CGEventRef> kUp = BuildPublicWindowKeyCgEventOnMainThread(
              op.windowNumber, NSEventTypeKeyUp, 0x24, @"\r", @"\r", 0, 0, nullptr, 0);
          ScopedCFRef<CGEventRef> abortUp = BuildPublicWindowKeyCgEventOnMainThread(
              op.windowNumber, NSEventTypeKeyUp, 0x24, @"\r", @"\r", 0, 0, nullptr, 0);
          if (!kDown || !kUp || !abortUp) { buildOk = false; break; }
          ScopedKeyEventItem dItem;
          dItem.event = std::move(kDown);
          dItem.abortKeyUpEvent = std::move(abortUp);
          dItem.sleepAfterMs = perCharSleepMs;
          dItem.isFirstKeyEvent = firstKey;
          dItem.marksKeyDown = true;
          dItem.countsChar = true;
          prebuilt->push_back(std::move(dItem));
          firstKey = false;

          ScopedKeyEventItem uItem;
          uItem.event = std::move(kUp);
          uItem.sleepAfterMs = perCharSleepMs;
          uItem.marksKeyUp = true;
          prebuilt->push_back(std::move(uItem));
        } else if ([sub isEqualToString:@"\t"]) {
          ScopedCFRef<CGEventRef> kDown = BuildPublicWindowKeyCgEventOnMainThread(
              op.windowNumber, NSEventTypeKeyDown, 0x30, @"\t", @"\t", 0, 0, nullptr, 0);
          ScopedCFRef<CGEventRef> kUp = BuildPublicWindowKeyCgEventOnMainThread(
              op.windowNumber, NSEventTypeKeyUp, 0x30, @"\t", @"\t", 0, 0, nullptr, 0);
          ScopedCFRef<CGEventRef> abortUp = BuildPublicWindowKeyCgEventOnMainThread(
              op.windowNumber, NSEventTypeKeyUp, 0x30, @"\t", @"\t", 0, 0, nullptr, 0);
          if (!kDown || !kUp || !abortUp) { buildOk = false; break; }
          ScopedKeyEventItem dItem;
          dItem.event = std::move(kDown);
          dItem.abortKeyUpEvent = std::move(abortUp);
          dItem.sleepAfterMs = perCharSleepMs;
          dItem.isFirstKeyEvent = firstKey;
          dItem.marksKeyDown = true;
          dItem.countsChar = true;
          prebuilt->push_back(std::move(dItem));
          firstKey = false;

          ScopedKeyEventItem uItem;
          uItem.event = std::move(kUp);
          uItem.sleepAfterMs = perCharSleepMs;
          uItem.marksKeyUp = true;
          prebuilt->push_back(std::move(uItem));
        } else {
          std::vector<UniChar> ubuf(sub.length);
          [sub getCharacters:ubuf.data() range:NSMakeRange(0, sub.length)];
          ScopedCFRef<CGEventRef> kDown = BuildPublicWindowKeyCgEventOnMainThread(
              op.windowNumber, NSEventTypeKeyDown, 0, sub, sub, 0, 0, ubuf.data(), ubuf.size());
          ScopedCFRef<CGEventRef> kUp = BuildPublicWindowKeyCgEventOnMainThread(
              op.windowNumber, NSEventTypeKeyUp, 0, sub, sub, 0, 0, ubuf.data(), ubuf.size());
          ScopedCFRef<CGEventRef> abortUp = BuildPublicWindowKeyCgEventOnMainThread(
              op.windowNumber, NSEventTypeKeyUp, 0, sub, sub, 0, 0, ubuf.data(), ubuf.size());
          if (!kDown || !kUp || !abortUp) { buildOk = false; break; }
          ScopedKeyEventItem dItem;
          dItem.event = std::move(kDown);
          dItem.abortKeyUpEvent = std::move(abortUp);
          dItem.sleepAfterMs = perCharSleepMs;
          dItem.isFirstKeyEvent = firstKey;
          dItem.marksKeyDown = true;
          dItem.countsChar = true;
          prebuilt->push_back(std::move(dItem));
          firstKey = false;

          ScopedKeyEventItem uItem;
          uItem.event = std::move(kUp);
          uItem.sleepAfterMs = perCharSleepMs;
          uItem.marksKeyUp = true;
          prebuilt->push_back(std::move(uItem));
        }
      }
      if (!prebuilt->empty()) prebuilt->back().sleepAfterMs = 0;
    } else {
      // press_key with safe modifier flagsChanged lifecycle (down -> keyDown -> keyUp -> modifier up).
      //
      // Universal macOS background shortcut routing:
      // In macOS AppKit, when a target process is in the background (NSApp.isActive == NO),
      // [NSApp keyWindow] is nil. In Chromium/Chrome/Electron, RenderWidgetHostViewCocoa::performKeyEquivalent:
      // returns NO when ![window isKeyWindow]; AppKit then routes Cmd+<menu-key> to [[NSApp mainMenu] performKeyEquivalent:],
      // which consumes the event (preventing keyDown:) and sends [NSApp sendAction:to:nil] to a nil keyWindow -> silent drop.
      //
      // For pure Cmd+A (Select All, keyCode 0x00 + kModCmd), macOS NSStandardKeyBinding document selection
      // (Cmd+ArrowUp -> Cmd+Shift+ArrowDown) is NOT bound to NSMenu, passes straight through keyDown: -> interpretKeyEvents:,
      // and universally selects all text across Chromium/Chrome/Electron (<input>, <textarea>, contenteditable),
      // AppKit NSTextField, and SwiftUI TextField in 100% background with zero focus steal or app hardcoding.
      if (op.keyCode == 0x00 && op.modifierMask == kModCmd) {
        op.shortcutRouting = "macos_standard_keybinding_select_all";
        const NSEventModifierFlags cmdNs = NSEventModifierFlagCommand;
        const CGEventFlags cmdCg = kCGEventFlagMaskCommand;
        const NSEventModifierFlags cmdShiftNs = NSEventModifierFlagCommand | NSEventModifierFlagShift;
        const CGEventFlags cmdShiftCg = kCGEventFlagMaskCommand | kCGEventFlagMaskShift;

        NSString* upChars = @"";
        NSString* upNoMod = @"";
        NSString* downChars = @"";
        NSString* downNoMod = @"";
        ResolveKeyStringsForMacKeyCode(0x7e, kModCmd, &upChars, &upNoMod);
        ResolveKeyStringsForMacKeyCode(0x7d, kModCmd | kModShift, &downChars, &downNoMod);

        ScopedCFRef<CGEventRef> cmdDown = BuildPublicWindowKeyCgEventOnMainThread(
            op.windowNumber, NSEventTypeFlagsChanged, 0x37, @"", @"", cmdNs, cmdCg, nullptr, 0);
        ScopedCFRef<CGEventRef> upDown = BuildPublicWindowKeyCgEventOnMainThread(
            op.windowNumber, NSEventTypeKeyDown, 0x7e, upChars, upNoMod, cmdNs, cmdCg, nullptr, 0);
        ScopedCFRef<CGEventRef> upUp = BuildPublicWindowKeyCgEventOnMainThread(
            op.windowNumber, NSEventTypeKeyUp, 0x7e, upChars, upNoMod, cmdNs, cmdCg, nullptr, 0);
        ScopedCFRef<CGEventRef> upAbort = BuildPublicWindowKeyCgEventOnMainThread(
            op.windowNumber, NSEventTypeKeyUp, 0x7e, upChars, upNoMod, 0, 0, nullptr, 0);
        ScopedCFRef<CGEventRef> shiftDown = BuildPublicWindowKeyCgEventOnMainThread(
            op.windowNumber, NSEventTypeFlagsChanged, 0x38, @"", @"", cmdShiftNs, cmdShiftCg, nullptr, 0);
        ScopedCFRef<CGEventRef> downDown = BuildPublicWindowKeyCgEventOnMainThread(
            op.windowNumber, NSEventTypeKeyDown, 0x7d, downChars, downNoMod, cmdShiftNs, cmdShiftCg, nullptr, 0);
        ScopedCFRef<CGEventRef> downUp = BuildPublicWindowKeyCgEventOnMainThread(
            op.windowNumber, NSEventTypeKeyUp, 0x7d, downChars, downNoMod, cmdShiftNs, cmdShiftCg, nullptr, 0);
        ScopedCFRef<CGEventRef> downAbort = BuildPublicWindowKeyCgEventOnMainThread(
            op.windowNumber, NSEventTypeKeyUp, 0x7d, downChars, downNoMod, 0, 0, nullptr, 0);
        ScopedCFRef<CGEventRef> shiftUp = BuildPublicWindowKeyCgEventOnMainThread(
            op.windowNumber, NSEventTypeFlagsChanged, 0x38, @"", @"", cmdNs, cmdCg, nullptr, 0);
        ScopedCFRef<CGEventRef> cmdUp = BuildPublicWindowKeyCgEventOnMainThread(
            op.windowNumber, NSEventTypeFlagsChanged, 0x37, @"", @"", 0, 0, nullptr, 0);
        ScopedCFRef<CGEventRef> relShift = BuildPublicWindowKeyCgEventOnMainThread(
            op.windowNumber, NSEventTypeFlagsChanged, 0x38, @"", @"", cmdNs, cmdCg, nullptr, 0);
        ScopedCFRef<CGEventRef> relCmd = BuildPublicWindowKeyCgEventOnMainThread(
            op.windowNumber, NSEventTypeFlagsChanged, 0x37, @"", @"", 0, 0, nullptr, 0);

        if (!cmdDown || !upDown || !upUp || !upAbort || !shiftDown || !downDown || !downUp || !downAbort ||
            !shiftUp || !cmdUp || !relShift || !relCmd) {
          buildOk = false;
        } else {
          modRel->push_back(std::move(relShift));
          modRel->push_back(std::move(relCmd));

          ScopedKeyEventItem e1;
          e1.event = std::move(cmdDown);
          e1.sleepAfterMs = 10;
          e1.isFirstKeyEvent = true;
          e1.marksModDown = true;
          prebuilt->push_back(std::move(e1));

          ScopedKeyEventItem e2;
          e2.event = std::move(upDown);
          e2.abortKeyUpEvent = std::move(upAbort);
          e2.sleepAfterMs = 12;
          e2.marksKeyDown = true;
          prebuilt->push_back(std::move(e2));

          ScopedKeyEventItem e3;
          e3.event = std::move(upUp);
          e3.sleepAfterMs = 10;
          e3.marksKeyUp = true;
          prebuilt->push_back(std::move(e3));

          ScopedKeyEventItem e4;
          e4.event = std::move(shiftDown);
          e4.sleepAfterMs = 10;
          e4.marksModDown = true;
          prebuilt->push_back(std::move(e4));

          ScopedKeyEventItem e5;
          e5.event = std::move(downDown);
          e5.abortKeyUpEvent = std::move(downAbort);
          e5.sleepAfterMs = 12;
          e5.marksKeyDown = true;
          e5.countsChar = true;
          prebuilt->push_back(std::move(e5));

          ScopedKeyEventItem e6;
          e6.event = std::move(downUp);
          e6.sleepAfterMs = 10;
          e6.marksKeyUp = true;
          prebuilt->push_back(std::move(e6));

          ScopedKeyEventItem e7;
          e7.event = std::move(shiftUp);
          e7.sleepAfterMs = 8;
          prebuilt->push_back(std::move(e7));

          ScopedKeyEventItem e8;
          e8.event = std::move(cmdUp);
          e8.sleepAfterMs = 0;
          e8.marksModUp = true;
          prebuilt->push_back(std::move(e8));
        }
      } else {
        // Flag standard macOS NSMenu-bound Cmd+ shortcuts so callers receive an honest diagnostic
        // that background macOS apps (with keyWindow == nil) may consume & drop menu key equivalents.
        const bool isMenuBoundCmdShortcut =
            (op.modifierMask == kModCmd &&
             (op.keyCode == 0x08 ||  // Cmd+C
              op.keyCode == 0x09 ||  // Cmd+V
              op.keyCode == 0x07 ||  // Cmd+X
              op.keyCode == 0x06 ||  // Cmd+Z
              op.keyCode == 0x03 ||  // Cmd+F
              op.keyCode == 0x0f ||  // Cmd+R
              op.keyCode == 0x25 ||  // Cmd+L
              op.keyCode == 0x11 ||  // Cmd+T
              op.keyCode == 0x0d)) ||  // Cmd+W
            (op.modifierMask == (kModCmd | kModShift) && op.keyCode == 0x06);  // Cmd+Shift+Z
        if (isMenuBoundCmdShortcut) {
          op.shortcutBackgroundLimitation = "macos_menu_key_equivalent_requires_key_window";
        }

        struct ModSpec {
          uint32_t bit;
          uint16_t vk;
          NSEventModifierFlags nsFlag;
          CGEventFlags cgFlag;
        };
        static const ModSpec kMods[] = {
            {kModCtrl, 0x3b, NSEventModifierFlagControl, kCGEventFlagMaskControl},
            {kModAlt, 0x3a, NSEventModifierFlagOption, kCGEventFlagMaskAlternate},
            {kModShift, 0x38, NSEventModifierFlagShift, kCGEventFlagMaskShift},
            {kModCmd, 0x37, NSEventModifierFlagCommand, kCGEventFlagMaskCommand},
        };
        NSEventModifierFlags combinedNsMods = 0;
        CGEventFlags combinedCgFlags = 0;
        std::vector<ModSpec> activeMods;
        for (const auto& m : kMods) {
          if ((op.modifierMask & m.bit) != 0) {
            activeMods.push_back(m);
          }
        }

        bool firstKey = true;
        for (const auto& m : activeMods) {
          combinedNsMods |= m.nsFlag;
          combinedCgFlags |= m.cgFlag;
          ScopedCFRef<CGEventRef> mDown = BuildPublicWindowKeyCgEventOnMainThread(
              op.windowNumber, NSEventTypeFlagsChanged, m.vk, @"", @"", combinedNsMods, combinedCgFlags, nullptr, 0);
          if (!mDown) { buildOk = false; break; }
          ScopedKeyEventItem mdItem;
          mdItem.event = std::move(mDown);
          mdItem.sleepAfterMs = 10;
          mdItem.isFirstKeyEvent = firstKey;
          mdItem.marksModDown = true;
          prebuilt->push_back(std::move(mdItem));
          firstKey = false;
        }
        // Build reverse-order modifier release events (also used on mid-dispatch abort!)
        if (buildOk && !activeMods.empty()) {
          NSEventModifierFlags remNs = combinedNsMods;
          CGEventFlags remCg = combinedCgFlags;
          for (auto it = activeMods.rbegin(); it != activeMods.rend(); ++it) {
            remNs &= ~it->nsFlag;
            remCg &= ~it->cgFlag;
            ScopedCFRef<CGEventRef> relCopy = BuildPublicWindowKeyCgEventOnMainThread(
                op.windowNumber, NSEventTypeFlagsChanged, it->vk, @"", @"", remNs, remCg, nullptr, 0);
            if (!relCopy) { buildOk = false; break; }
            modRel->push_back(std::move(relCopy));
          }
        }

        if (buildOk) {
          NSString* chars = @"";
          NSString* charsNoMod = @"";
          ResolveKeyStringsForMacKeyCode(static_cast<uint16_t>(op.keyCode), op.modifierMask, &chars, &charsNoMod);
          ScopedCFRef<CGEventRef> kDown = BuildPublicWindowKeyCgEventOnMainThread(
              op.windowNumber, NSEventTypeKeyDown, static_cast<uint16_t>(op.keyCode), chars, charsNoMod, combinedNsMods, combinedCgFlags, nullptr, 0);
          ScopedCFRef<CGEventRef> kUp = BuildPublicWindowKeyCgEventOnMainThread(
              op.windowNumber, NSEventTypeKeyUp, static_cast<uint16_t>(op.keyCode), chars, charsNoMod, combinedNsMods, combinedCgFlags, nullptr, 0);
          ScopedCFRef<CGEventRef> abortUp = BuildPublicWindowKeyCgEventOnMainThread(
              op.windowNumber, NSEventTypeKeyUp, static_cast<uint16_t>(op.keyCode), chars, charsNoMod, 0, 0, nullptr, 0);
          if (!kDown || !kUp || !abortUp) {
            buildOk = false;
          } else {
            ScopedKeyEventItem dItem;
            dItem.event = std::move(kDown);
            dItem.abortKeyUpEvent = std::move(abortUp);
            dItem.sleepAfterMs = 15;
            dItem.isFirstKeyEvent = firstKey;
            dItem.marksKeyDown = true;
            dItem.countsChar = true;
            prebuilt->push_back(std::move(dItem));

            ScopedKeyEventItem uItem;
            uItem.event = std::move(kUp);
            uItem.sleepAfterMs = activeMods.empty() ? 0 : 10;
            uItem.marksKeyUp = true;
            prebuilt->push_back(std::move(uItem));
          }
        }

        if (buildOk && !activeMods.empty()) {
          NSEventModifierFlags remNs = combinedNsMods;
          CGEventFlags remCg = combinedCgFlags;
          for (size_t idx = activeMods.size(); idx > 0; --idx) {
            const auto& m = activeMods[idx - 1];
            remNs &= ~m.nsFlag;
            remCg &= ~m.cgFlag;
            ScopedCFRef<CGEventRef> mUp = BuildPublicWindowKeyCgEventOnMainThread(
                op.windowNumber, NSEventTypeFlagsChanged, m.vk, @"", @"", remNs, remCg, nullptr, 0);
            if (!mUp) { buildOk = false; break; }
            ScopedKeyEventItem muItem;
            muItem.event = std::move(mUp);
            muItem.sleepAfterMs = (idx == 1) ? 0 : 8;
            muItem.marksModUp = (idx == 1);
            prebuilt->push_back(std::move(muItem));
          }
        }
      }
    }
  }

  if (!buildOk || prebuilt->empty()) {
    return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "keyboard_event_build_failed", "Failed to build window-scoped macOS keyboard events."));
  }
  op.prebuiltEvents = std::move(prebuilt);
  op.modReleaseEvents = std::move(modRel);

  op.deadlineMs = NowMs() + timeoutMs;
  op.expectedEmergencySeq = gGlobalEmergencySeq.load(std::memory_order_acquire);
  InstallMainThreadFocusObserverIfNeeded();
  RefreshMainThreadFocusSnapshot(false, 0);

  auto preState = std::make_shared<ScopedDirectUiOpState>();
  {
    std::lock_guard<std::mutex> slk(gScopedDirectUiMutex);
    if (gCancelledScopedOpIds.count(op.operationId) > 0 ||
        gGlobalEmergencySeq.load(std::memory_order_acquire) != op.expectedEmergencySeq) {
      return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "cancelled", "Scoped keyboard action cancelled prior to enqueue."));
    }
    if (gScopedActiveTargetKeys.count(op.targetKey) > 0) {
      return ResolvedPromise(env, MakeCheckboxSyncPreError(env, "target_window_conflict", "Target window already has an active concurrent independent operation."));
    }
    gScopedActiveTargetKeys.insert(op.targetKey);
    gScopedDirectUiStates[op.operationId] = preState;
  }
  op.preRegisteredState = preState;

  return ScheduleDedicatedAsyncWork<ScopedWindowKeyboardResult>(
      env,
      "computer_use_perform_scoped_window_keyboard_action",
      [op](uint64_t) -> ScopedWindowKeyboardResult {
        return RunScopedWindowKeyboardActionWorker(op);
      },
      ScopedWindowKeyboardResultToJs);
}

napi_value SetOverlayWindowIdsApi(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  std::unordered_set<int64_t> clickThrough;
  std::unordered_set<int64_t> interactive;
  auto readIdArray = [&](napi_value obj, const char* key, std::unordered_set<int64_t>* dst) {
    napi_value arr = nullptr;
    bool isArr = false;
    if (napi_get_named_property(env, obj, key, &arr) == napi_ok && arr &&
        napi_is_array(env, arr, &isArr) == napi_ok && isArr) {
      uint32_t len = 0;
      napi_get_array_length(env, arr, &len);
      const uint32_t capped = std::min<uint32_t>(len, 64);
      for (uint32_t i = 0; i < capped; ++i) {
        napi_value elem = nullptr;
        int64_t wid = 0;
        if (napi_get_element(env, arr, i, &elem) == napi_ok && elem &&
            napi_get_value_int64(env, elem, &wid) == napi_ok && wid > 0) {
          dst->insert(wid);
        }
      }
    }
  };
  if (argc >= 1) {
    napi_valuetype vt = napi_undefined;
    if (napi_typeof(env, argv[0], &vt) == napi_ok && vt == napi_object) {
      readIdArray(argv[0], "clickThroughIds", &clickThrough);
      readIdArray(argv[0], "interactiveIds", &interactive);
    }
  }
  {
    std::lock_guard<std::mutex> olk(gOverlayWindowIdsMutex);
    gClickThroughOverlayWindowIds = std::move(clickThrough);
    gInteractiveOverlayWindowIds = std::move(interactive);
  }
  return MakeOkResult(env);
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
  AbortAllScopedDirectUi();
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
  RemoveMainThreadFocusObservers();
  if (tsfn) {
    napi_release_threadsafe_function(tsfn, napi_tsfn_abort);
  }
}

napi_value Init(napi_env env, napi_value exports) {
  napi_add_env_cleanup_hook(env, CleanupAtExit, nullptr);
  InstallMainThreadFocusObserverIfNeeded();
  SetPropInt32(env, exports, "abiVersion", kNativeAbiVersion);
  napi_property_descriptor props[] = {
      {"getProcessIdentity", nullptr, GetProcessIdentityApi, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"getStatus", nullptr, GetStatus, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"getStatusAsync", nullptr, GetStatusAsyncApi, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"setEventCallback", nullptr, SetEventCallback, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"startMonitor", nullptr, StartMonitor, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"stopMonitor", nullptr, StopMonitor, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"getForegroundWindow", nullptr, GetForegroundWindowApi, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"getPointerTargetWindow", nullptr, GetPointerTargetWindowApi, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"drainTakeoverSignals", nullptr, DrainTakeoverSignalsApi, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"setScopedTakeoverWatch", nullptr, SetScopedTakeoverWatchApi, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"cancelActive", nullptr, CancelActive, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"emergencyRelease", nullptr, EmergencyRelease, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"moveMouse", nullptr, MoveMouse, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"clickMouse", nullptr, ClickMouse, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"dragMouse", nullptr, DragMouse, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"scrollMouse", nullptr, ScrollMouse, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"typeText", nullptr, TypeText, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"pressKey", nullptr, PressKey, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"setCheckboxState", nullptr, SetCheckboxState, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"setScopedCheckboxState", nullptr, SetScopedCheckboxState, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"cancelScopedDirectUi", nullptr, CancelScopedDirectUi, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"readMonotonicUptimeRawNs", nullptr, ReadMonotonicUptimeRawNsApi, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"listWindows", nullptr, ListWindowsApi, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"queryWindowsVisibility", nullptr, QueryWindowsVisibilityApi, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"captureWindow", nullptr, CaptureWindowApi, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"inspectWindowAxTree", nullptr, InspectWindowAxTreeApi, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"performScopedAxAction", nullptr, PerformScopedAxActionApi, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"performScopedWindowCoordAction", nullptr, PerformScopedWindowCoordActionApi, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"performScopedWindowKeyboardAction", nullptr, PerformScopedWindowKeyboardActionApi, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"setOverlayWindowIds", nullptr, SetOverlayWindowIdsApi, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  napi_define_properties(env, exports, sizeof(props) / sizeof(props[0]), props);
  return exports;
}

}  // namespace

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
