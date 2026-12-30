#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <objbase.h>
#include <oleauto.h>
#include <uiautomation.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <deque>
#include <iomanip>
#include <iostream>
#include <limits>
#include <map>
#include <memory>
#include <mutex>
#include <random>
#include <sstream>
#include <string>
#include <thread>
#include <unordered_map>
#include <unordered_set>
#include <vector>

namespace {

constexpr uint32_t kModShift = 1u << 0;
constexpr uint32_t kModCtrl = 1u << 1;
constexpr uint32_t kModAlt = 1u << 2;
constexpr uint32_t kModWin = 1u << 3;

constexpr uint32_t kBtnLeft = 1u << 0;
constexpr uint32_t kBtnRight = 1u << 1;
constexpr uint32_t kBtnMiddle = 1u << 2;

constexpr int64_t kMousePreemptCooldownMs = 1500;
constexpr int64_t kKeyPreemptCooldownMs = 2000;
constexpr int64_t kHeartbeatMaxAgeMs = 2500;
constexpr int64_t kOwnEchoTimeoutMs = 150;
constexpr double kMouseMovePreemptThresholdPx = 5.0;
constexpr double kActiveInjectPreemptThresholdPx = 3.0;
constexpr double kOwnInjectAlignIgnorePx = 1.5;
constexpr int64_t kOwnInjectAlignWindowMs = 15;
constexpr int64_t kPhysAccumWindowMs = 120;
constexpr double kRawAbsolutePreemptThreshold = 24.0;

enum class EchoMode {
  None = 0,
  Mouse = 1,
  Keyboard = 2,
};

int64_t NowMs() {
  using namespace std::chrono;
  return duration_cast<milliseconds>(steady_clock::now().time_since_epoch()).count();
}

int64_t WallClockMs() {
  using namespace std::chrono;
  return duration_cast<milliseconds>(system_clock::now().time_since_epoch()).count();
}

ULONG_PTR GenerateEventMagic() {
  std::random_device rd;
  uint64_t a = (static_cast<uint64_t>(rd()) << 32) ^ static_cast<uint64_t>(rd());
  LARGE_INTEGER qpc{};
  QueryPerformanceCounter(&qpc);
  uint64_t mixed = a ^ static_cast<uint64_t>(qpc.QuadPart) ^
                   (static_cast<uint64_t>(GetCurrentProcessId()) << 16) ^ 0x5F10B5C0A5A5A5A5ULL;
  ULONG_PTR res = static_cast<ULONG_PTR>(mixed);
  return res == 0 ? static_cast<ULONG_PTR>(0x5F10B5C0u) : res;
}

const ULONG_PTR gEventMagic = GenerateEventMagic();

// ---- Global Monitor & Shared Control State (used in --daemon mode) ----

std::mutex gInjectMutex;

std::atomic<bool> gDaemonMode{false};
std::atomic<bool> gMonitorRunning{false};
std::atomic<bool> gHooksInstalled{false};
std::atomic<bool> gRawInputInstalled{false};
std::atomic<bool> gFaultListenerLost{false};
std::atomic<int64_t> gMonitorHeartbeatMs{0};
std::atomic<DWORD> gMonitorThreadId{0};

std::atomic<uint64_t> gControlEpoch{1};
std::atomic<uint64_t> gCancelSeq{0};
std::atomic<bool> gCancelRequested{false};
std::atomic<bool> gInjectionActive{false};
std::atomic<bool> gAnyPhysicalMouseDeltaDuringAction{false};

std::atomic<int64_t> gPreemptedUntilMs{0};
std::atomic<int64_t> gLastPreemptWallMs{0};
std::atomic<int32_t> gLastPreemptKind{0};  // 0=none,1=mouse_move,2=mouse_button,3=scroll,4=keyboard
std::atomic<uint64_t> gPreemptSeq{0};

std::atomic<int64_t> gLastOwnEchoMs{0};
std::atomic<uint64_t> gMouseOwnEchoCount{0};
std::atomic<uint64_t> gKeyOwnEchoCount{0};
std::atomic<uint64_t> gExternalMouseEventCount{0};
std::atomic<uint64_t> gMonitorLifecycleSeq{0};

// ---- Immortal Own Click-Through Overlay HWND Registry & Bounded SPSC Critical Takeover Queue ----
constexpr size_t kRawSignalRingCap = 64;
constexpr size_t kResolvedSignalRingCap = 64;

struct OverlayHwndRegistry {
  std::mutex mu;
  DWORD hostPid = 0;
  std::unordered_set<uint64_t> clickThroughHwnds;
};

OverlayHwndRegistry* GetOverlayHwndRegistry() {
  static OverlayHwndRegistry* reg = new OverlayHwndRegistry();
  return reg;
}

struct RawTakeoverSignal {
  uint64_t seq = 0;
  uint64_t monitorGen = 0;  // active watch/lifecycle generation (unique across watch & monitor restarts)
  int32_t kind = 0;  // 2=mouse_button, 3=mouse_scroll, 4=keyboard
  bool hasPoint = false;
  double x = 0.0;
  double y = 0.0;
  // Event-time foreground identity captured synchronously inside WH_KEYBOARD_LL / WH_MOUSE_LL (<2us, zero keycodes/text).
  bool eventFgCaptured = false;
  DWORD eventFgPid = 0;
  uint64_t eventFgWindowId = 0;
};

struct PointerHitResult {
  bool valid = false;
  bool ambiguous = false;
  DWORD pid = 0;
  uint64_t windowId = 0;
};

struct ResolvedTakeoverSignal {
  uint64_t seq = 0;
  uint64_t monitorGen = 0;
  int32_t kind = 0;
  bool eventTimeTargetProven = false;
  bool hasPointerHit = false;
  bool hitValid = false;
  bool hitAmbiguous = false;
  DWORD hitPid = 0;
  uint64_t hitWindowId = 0;
  bool fgValid = false;
  bool fgAmbiguous = false;
  DWORD fgPid = 0;
  uint64_t fgWindowId = 0;
};

struct TakeoverSignalStore {
  std::mutex resolveMu;
  std::deque<ResolvedTakeoverSignal> resolved;
  uint64_t activeGen = 0;
  uint64_t latestResolvedSeq = 0;
};

TakeoverSignalStore* GetTakeoverSignalStore() {
  static TakeoverSignalStore* store = new TakeoverSignalStore();
  return store;
}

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
std::atomic<int64_t> gLastHookMouseBtnOrWheelMs{0};
std::atomic<int64_t> gLastHookKeyMs{0};
std::atomic<HANDLE> gSignalWakeEvent{nullptr};
uint64_t gHookProducerGen = 0;
uint64_t gHookProducerSeq = 0;
RawTakeoverSignal gRawSignalRing[kRawSignalRingCap];

uint64_t PackGenSeq(uint64_t gen, uint64_t seq) {
  return ((gen & 0xFFFFFFFFULL) << 32) | (seq & 0xFFFFFFFFULL);
}

uint64_t UnpackGen(uint64_t packed) {
  return (packed >> 32) & 0xFFFFFFFFULL;
}

uint64_t UnpackSeq(uint64_t packed) {
  return packed & 0xFFFFFFFFULL;
}

// Non-blocking (<2us) event-time foreground window capture for WH_KEYBOARD_LL / WH_MOUSE_LL.
// Reads ONLY root HWND + owner PID; ZERO SendMessage, ZERO keycodes, ZERO window text!
void CaptureEventTimeForegroundFast(bool* outCaptured, DWORD* outPid, uint64_t* outWindowId) {
  *outCaptured = false;
  *outPid = 0;
  *outWindowId = 0;
  HWND fg = GetForegroundWindow();
  if (!fg) return;
  HWND root = GetAncestor(fg, GA_ROOT);
  HWND target = root ? root : fg;
  if (!target) return;
  DWORD pid = 0;
  GetWindowThreadProcessId(target, &pid);
  if (pid == 0) return;
  *outCaptured = true;
  *outPid = pid;
  *outWindowId = static_cast<uint64_t>(reinterpret_cast<uintptr_t>(target));
}

void WakeSignalResolverFromHook() {
  HANDLE ev = gSignalWakeEvent.load(std::memory_order_acquire);
  if (ev != nullptr) {
    SetEvent(ev);
  }
}

// Wait-free, zero-heap, zero-lock SPSC push from monitorThread hooks ONLY.
// - Watch OFF (gActiveWatchGen == 0): returns immediately without consuming sequence numbers!
// - Continuous WM_MOUSEMOVE NEVER calls this and can NEVER overwrite critical signals!
void PushCriticalTakeoverSignalFromHook(
    int32_t kind,
    bool hasPoint,
    double x,
    double y,
    bool eventFgCaptured,
    DWORD eventFgPid,
    uint64_t eventFgWindowId) {
  const uint64_t wg = gActiveWatchGen.load(std::memory_order_acquire);
  if (wg == 0) {
    return;
  }
  if (gHookProducerGen != wg) {
    gHookProducerGen = wg;
    gHookProducerSeq = 0;
  }
  const uint64_t seq = ++gHookProducerSeq;

  const uint64_t tail = gRawRingTail.load(std::memory_order_relaxed);
  const uint64_t head = gRawRingHead.load(std::memory_order_acquire);
  if ((tail - head) >= kRawSignalRingCap) {
    gRawRingOverflowGen.store(wg, std::memory_order_release);
    gRawRingOverflowSeq.store(seq, std::memory_order_release);
    gProducerState.store(PackGenSeq(wg, seq), std::memory_order_release);
    WakeSignalResolverFromHook();
    return;
  }
  RawTakeoverSignal& slot = gRawSignalRing[tail % kRawSignalRingCap];
  slot.seq = seq;
  slot.monitorGen = wg;
  slot.kind = kind;
  slot.hasPoint = hasPoint;
  slot.x = x;
  slot.y = y;
  slot.eventFgCaptured = eventFgCaptured;
  slot.eventFgPid = eventFgPid;
  slot.eventFgWindowId = eventFgWindowId;
  gRawRingTail.store(tail + 1, std::memory_order_release);
  // Publish gProducerState AFTER slot & gRawRingTail so readers never observe seq before the slot is readable!
  gProducerState.store(PackGenSeq(wg, seq), std::memory_order_release);
  WakeSignalResolverFromHook();
}

std::atomic<double> gLastInjectedX{0.0};
std::atomic<double> gLastInjectedY{0.0};
std::atomic<int64_t> gLastInjectedAtMs{0};
std::atomic<double> gLastPhysMouseX{std::numeric_limits<double>::quiet_NaN()};
std::atomic<double> gLastPhysMouseY{std::numeric_limits<double>::quiet_NaN()};
std::atomic<double> gPhysAccumDx{0.0};
std::atomic<double> gPhysAccumDy{0.0};
std::atomic<int64_t> gPhysAccumWindowStartMs{0};

// Raw Input accumulation state (accessed on monitor thread)
double gRawRelAccumDx = 0.0;
double gRawRelAccumDy = 0.0;
int64_t gRawRelWindowStartMs = 0;
bool gHasRawAbsBaseline = false;
double gLastRawAbsX = 0.0;
double gLastRawAbsY = 0.0;

struct HeldLedger {
  uint32_t mouseButtonsMask = 0;
  uint32_t modifiersMask = 0;
  std::vector<WORD> vkCodes;
};

HeldLedger gLedger;

struct InjectionScopeGuard {
  InjectionScopeGuard() {
    gAnyPhysicalMouseDeltaDuringAction.store(false, std::memory_order_release);
    gInjectionActive.store(true, std::memory_order_release);
  }
  ~InjectionScopeGuard() {
    gInjectionActive.store(false, std::memory_order_release);
  }
};

bool ParseFiniteDouble(const std::string& s, double* out) {
  if (s.empty() || !out) return false;
  char* end = nullptr;
  double v = std::strtod(s.c_str(), &end);
  if (end == s.c_str() || *end != '\0' || !std::isfinite(v)) return false;
  *out = v;
  return true;
}

bool ParseStrictInt(const std::string& s, int* out) {
  if (s.empty() || !out) return false;
  char* end = nullptr;
  long v = std::strtol(s.c_str(), &end, 10);
  if (end == s.c_str() || *end != '\0' || v < std::numeric_limits<int>::min() || v > std::numeric_limits<int>::max()) {
    return false;
  }
  *out = static_cast<int>(v);
  return true;
}

bool ParseStrictUInt32(const std::string& s, uint32_t* out) {
  if (s.empty() || !out || s[0] == '-') return false;
  char* end = nullptr;
  unsigned long v = std::strtoul(s.c_str(), &end, 10);
  if (end == s.c_str() || *end != '\0' || v > std::numeric_limits<uint32_t>::max()) return false;
  *out = static_cast<uint32_t>(v);
  return true;
}

const char* PreemptKindToString(int32_t kind) {
  switch (kind) {
    case 1: return "mouse_move";
    case 2: return "mouse_button";
    case 3: return "mouse_scroll";
    case 4: return "keyboard";
    default: return "none";
  }
}

void EmitJsonLine(const std::string& json) {
  static std::mutex* mu = new std::mutex();
  std::lock_guard<std::mutex> lk(*mu);
  std::cout << json << "\n" << std::flush;
}

std::string WideToUtf8(const std::wstring& wide) {
  if (wide.empty()) return "";
  int needed = WideCharToMultiByte(CP_UTF8, 0, wide.data(), static_cast<int>(wide.size()), nullptr, 0, nullptr, nullptr);
  if (needed <= 0) return "";
  std::string out(static_cast<size_t>(needed), '\0');
  WideCharToMultiByte(CP_UTF8, 0, wide.data(), static_cast<int>(wide.size()), out.data(), needed, nullptr, nullptr);
  return out;
}

std::string JsonEscape(const std::string& s) {
  std::string out;
  out.reserve(s.size() + 8);
  for (unsigned char c : s) {
    switch (c) {
      case '"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\b': out += "\\b"; break;
      case '\f': out += "\\f"; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default:
        if (c < 0x20) {
          char buf[8];
          std::snprintf(buf, sizeof(buf), "\\u%04x", c);
          out += buf;
        } else {
          out.push_back(static_cast<char>(c));
        }
    }
  }
  return out;
}

std::string MakeStringArrayJson(const std::vector<std::string>& items) {
  std::ostringstream oss;
  oss << "[";
  for (size_t i = 0; i < items.size(); ++i) {
    if (i > 0) oss << ",";
    oss << "\"" << JsonEscape(items[i]) << "\"";
  }
  oss << "]";
  return oss.str();
}

void EnablePerMonitorDpiAwareness() {
  using SetCtxFn = BOOL(WINAPI*)(HANDLE);
  HMODULE user32 = GetModuleHandleW(L"user32.dll");
  if (!user32) return;
  auto fn = reinterpret_cast<SetCtxFn>(
      GetProcAddress(user32, "SetProcessDpiAwarenessContext"));
  if (fn) {
    fn(reinterpret_cast<HANDLE>(static_cast<intptr_t>(-4)));
  }
}

bool IsCurrentProcessElevated() {
  HANDLE token = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) {
    return false;
  }
  TOKEN_ELEVATION elevation{};
  DWORD size = 0;
  BOOL ok = GetTokenInformation(token, TokenElevation, &elevation, sizeof(elevation), &size);
  CloseHandle(token);
  return ok && elevation.TokenIsElevated != 0;
}

bool IsInputDesktopAccessible() {
  HDESK desk = OpenInputDesktop(0, FALSE, DESKTOP_WRITEOBJECTS);
  if (!desk) {
    return false;
  }
  CloseDesktop(desk);
  return true;
}

bool IsPidElevated(DWORD pid) {
  if (pid == 0) return true;
  if (pid == GetCurrentProcessId()) {
    return IsCurrentProcessElevated();
  }
  HANDLE proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!proc) {
    return true;  // Fail-closed: cannot query -> treat as potentially elevated / protected
  }
  HANDLE token = nullptr;
  if (!OpenProcessToken(proc, TOKEN_QUERY, &token)) {
    CloseHandle(proc);
    return true;
  }
  TOKEN_ELEVATION elevation{};
  DWORD size = 0;
  BOOL ok = GetTokenInformation(token, TokenElevation, &elevation, sizeof(elevation), &size);
  CloseHandle(token);
  CloseHandle(proc);
  return ok ? (elevation.TokenIsElevated != 0) : true;
}

bool IsWindowProcessElevated(HWND hwnd) {
  if (!hwnd) return false;
  DWORD pid = 0;
  GetWindowThreadProcessId(hwnd, &pid);
  if (pid == 0) return false;
  return IsPidElevated(pid);
}

bool IsTargetWindowUipiBlocked(HWND hwnd) {
  if (!hwnd) return false;
  if (IsCurrentProcessElevated()) return false;
  return IsWindowProcessElevated(hwnd);
}

bool IsPointUipiBlocked(double physX, double physY) {
  if (IsCurrentProcessElevated()) return false;
  POINT pt{static_cast<LONG>(std::llround(physX)), static_cast<LONG>(std::llround(physY))};
  HWND hwnd = WindowFromPoint(pt);
  if (!hwnd) return false;
  HWND root = GetAncestor(hwnd, GA_ROOT);
  return IsTargetWindowUipiBlocked(root ? root : hwnd);
}

struct ForegroundWindowInfo {
  bool valid = false;
  DWORD pid = 0;
  std::string appName;
  std::string title;
  uint64_t windowId = 0;
};

ForegroundWindowInfo QueryForegroundWindow() {
  ForegroundWindowInfo info;
  HWND hwnd = GetForegroundWindow();
  if (!hwnd) return info;

  DWORD pid = 0;
  GetWindowThreadProcessId(hwnd, &pid);
  info.valid = pid != 0;
  info.pid = pid;
  info.windowId = reinterpret_cast<uintptr_t>(hwnd);

  wchar_t titleBuf[512]{};
  int tLen = GetWindowTextW(hwnd, titleBuf, 511);
  if (tLen > 0) info.title = WideToUtf8(std::wstring(titleBuf, static_cast<size_t>(tLen)));

  if (pid != 0) {
    HANDLE proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (proc) {
      wchar_t pathBuf[1024]{};
      DWORD pLen = 1023;
      if (QueryFullProcessImageNameW(proc, 0, pathBuf, &pLen) && pLen > 0) {
        std::wstring fullPath(pathBuf, pLen);
        size_t slash = fullPath.find_last_of(L"\\/");
        info.appName = WideToUtf8(slash == std::wstring::npos ? fullPath : fullPath.substr(slash + 1));
      }
      CloseHandle(proc);
    }
  }
  return info;
}

std::string ForegroundWindowJson(const ForegroundWindowInfo& fg) {
  if (!fg.valid) return "null";
  std::ostringstream oss;
  oss << "{\"pid\":" << fg.pid
      << ",\"app_name\":\"" << JsonEscape(fg.appName) << "\""
      << ",\"bundle_id\":\"\""
      << ",\"title\":\"" << JsonEscape(fg.title) << "\""
      << ",\"window_id\":" << fg.windowId << "}";
  return oss.str();
}

bool IsWindowDwmCloaked(HWND hwnd) {
  using DwmGetWindowAttributeFn = HRESULT(WINAPI*)(HWND, DWORD, PVOID, DWORD);
  static DwmGetWindowAttributeFn fn = []() -> DwmGetWindowAttributeFn {
    HMODULE mod = GetModuleHandleW(L"dwmapi.dll");
    if (!mod) mod = LoadLibraryW(L"dwmapi.dll");
    if (!mod) return nullptr;
    return reinterpret_cast<DwmGetWindowAttributeFn>(GetProcAddress(mod, "DwmGetWindowAttribute"));
  }();
  if (!fn || !hwnd) return false;
  DWORD cloaked = 0;
  constexpr DWORD kDwmwaCloaked = 14;
  return SUCCEEDED(fn(hwnd, kDwmwaCloaked, &cloaked, sizeof(cloaked))) && cloaked != 0;
}

// Exclude ONLY our own verified click-through border/cursor overlay window(s).
// MUST NEVER skip normal own Flops windows, Emergency Stop dock, or self-built target windows!
bool IsOwnClickThroughOverlayWindow(HWND hwnd) {
  if (!hwnd) return false;
  const LONG_PTR exStyle = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
  if ((exStyle & (WS_EX_TRANSPARENT | WS_EX_LAYERED)) != (WS_EX_TRANSPARENT | WS_EX_LAYERED)) {
    return false;
  }
  DWORD winPid = 0;
  GetWindowThreadProcessId(hwnd, &winPid);
  if (winPid == 0) return false;
  const uint64_t hval = static_cast<uint64_t>(reinterpret_cast<uintptr_t>(hwnd));
  OverlayHwndRegistry* reg = GetOverlayHwndRegistry();
  DWORD hostPid = 0;
  bool registered = false;
  {
    std::lock_guard<std::mutex> lk(reg->mu);
    hostPid = reg->hostPid;
    registered = reg->clickThroughHwnds.count(hval) > 0;
  }
  if (registered && (hostPid == 0 || winPid == hostPid)) {
    return true;
  }
  if (hostPid != 0 && winPid == hostPid && (exStyle & WS_EX_NOACTIVATE) != 0) {
    wchar_t titleBuf[128]{};
    const int len = GetWindowTextW(hwnd, titleBuf, 127);
    if (len > 0) {
      const std::string t = WideToUtf8(std::wstring(titleBuf, static_cast<size_t>(len)));
      if (t == "Flops AI \xe6\xa1\x8c\xe9\x9d\xa2\xe6\x8e\xa7\xe5\x88\xb6\xe8\xbe\xb9\xe6\xa1\x86" ||
          t == "Flops AI Visual Indicator") {
        return true;
      }
    }
  }
  return false;
}

PointerHitResult HitTestPointerWindowAtPoint(LONG px, LONG py, uint64_t excludeHwnd = 0) {
  PointerHitResult out;
  POINT pt{px, py};
  HWND hwnd = WindowFromPoint(pt);
  if (hwnd) {
    HWND root = GetAncestor(hwnd, GA_ROOT);
    HWND target = root ? root : hwnd;
    const uint64_t targetVal = static_cast<uint64_t>(reinterpret_cast<uintptr_t>(target));
    if (target && (excludeHwnd == 0 || targetVal != excludeHwnd) && !IsOwnClickThroughOverlayWindow(target)) {
      DWORD pid = 0;
      GetWindowThreadProcessId(target, &pid);
      if (pid != 0) {
        out.valid = true;
        out.pid = pid;
        out.windowId = targetVal;
        return out;
      }
      out.ambiguous = true;
      return out;
    }
  }

  // Fallback Z-order walk when WindowFromPoint hit our own click-through fullscreen border/cursor overlay
  // or the caller-specified transient drag-preview window:
  // skips ONLY invisible/iconic/cloaked windows and verified own click-through overlays (never normal own windows!).
  struct ZWalkCtx {
    POINT pt;
    uint64_t excludeHwnd;
    PointerHitResult result;
  } ctx{pt, excludeHwnd, out};

  EnumWindows(
      [](HWND h, LPARAM lp) -> BOOL {
        auto* c = reinterpret_cast<ZWalkCtx*>(lp);
        if (!IsWindowVisible(h) || IsIconic(h) || IsWindowDwmCloaked(h)) return TRUE;
        const uint64_t hval = static_cast<uint64_t>(reinterpret_cast<uintptr_t>(h));
        if (c->excludeHwnd != 0 && hval == c->excludeHwnd) return TRUE;
        RECT rc{};
        if (!GetWindowRect(h, &rc) || rc.right <= rc.left || rc.bottom <= rc.top) return TRUE;
        if (!PtInRect(&rc, c->pt)) return TRUE;
        if (IsOwnClickThroughOverlayWindow(h)) return TRUE;
        DWORD pid = 0;
        GetWindowThreadProcessId(h, &pid);
        if (pid == 0) {
          c->result.ambiguous = true;
          return FALSE;
        }
        c->result.valid = true;
        c->result.pid = pid;
        c->result.windowId = hval;
        return FALSE;
      },
      reinterpret_cast<LPARAM>(&ctx));
  return ctx.result;
}

void ResetTakeoverQueuesLocked(TakeoverSignalStore* store, uint64_t nextActiveGen = 0) {
  const uint64_t tail = gRawRingTail.load(std::memory_order_acquire);
  gRawRingHead.store(tail, std::memory_order_release);
  store->resolved.clear();
  store->activeGen = nextActiveGen;
  store->latestResolvedSeq = 0;
  gRawRingOverflowGen.store(0, std::memory_order_release);
  gRawRingOverflowSeq.store(0, std::memory_order_release);
}

void DrainRawTakeoverSignalsLocked(TakeoverSignalStore* store) {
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
  const uint64_t activeGen = store->activeGen;
  for (size_t i = 0; i < count; ++i) {
    const RawTakeoverSignal& raw = batch[i];
    // Strictly isolate cross-generation trailing raw signals from prior watch lifecycles!
    if (activeGen == 0 || raw.monitorGen != activeGen) {
      continue;
    }
    ResolvedTakeoverSignal rs;
    rs.seq = raw.seq;
    rs.monitorGen = raw.monitorGen;
    rs.kind = raw.kind;
    if (raw.kind == 2 || raw.kind == 3) {
      rs.hasPointerHit = true;
      if (raw.hasPoint && std::isfinite(raw.x) && std::isfinite(raw.y)) {
        const PointerHitResult hit = HitTestPointerWindowAtPoint(
            static_cast<LONG>(std::llround(raw.x)),
            static_cast<LONG>(std::llround(raw.y)));
        rs.hitValid = hit.valid && !hit.ambiguous;
        rs.hitAmbiguous = hit.ambiguous;
        rs.hitPid = hit.pid;
        rs.hitWindowId = hit.windowId;
      } else {
        rs.hitValid = false;
        rs.hitAmbiguous = true;
      }
      if (raw.eventFgCaptured && raw.eventFgPid != 0 && raw.eventFgWindowId != 0) {
        rs.fgValid = true;
        rs.fgAmbiguous = false;
        rs.fgPid = raw.eventFgPid;
        rs.fgWindowId = raw.eventFgWindowId;
      } else {
        // Fallback if event-time foreground wasn't captured (e.g. RawInput fallback): fail-closed!
        rs.fgValid = false;
        rs.fgAmbiguous = true;
        rs.fgPid = 0;
        rs.fgWindowId = 0;
      }
      rs.eventTimeTargetProven = rs.hitValid && rs.fgValid;
    } else {
      // Keyboard (Audit 34/35): use ONLY the synchronous event-time foreground HWND/PID captured inside
      // WH_KEYBOARD_LL (NEVER async resolve-time QueryForegroundWindow, which could misattribute A->C switches!).
      rs.hasPointerHit = false;
      if (raw.eventFgCaptured && raw.eventFgPid != 0 && raw.eventFgWindowId != 0) {
        rs.fgValid = true;
        rs.fgAmbiguous = false;
        rs.fgPid = raw.eventFgPid;
        rs.fgWindowId = raw.eventFgWindowId;
        rs.eventTimeTargetProven = true;
      } else {
        rs.fgValid = false;
        rs.fgAmbiguous = true;
        rs.fgPid = 0;
        rs.fgWindowId = 0;
        rs.eventTimeTargetProven = false;
      }
    }

    store->resolved.push_back(rs);
    if (rs.seq > store->latestResolvedSeq) {
      store->latestResolvedSeq = rs.seq;
    }
    while (store->resolved.size() > kResolvedSignalRingCap) {
      store->resolved.pop_front();
    }
  }
}

bool DoesSignalWindowCollideTargetWin(DWORD targetPid, uint64_t targetHwnd, DWORD obsPid, uint64_t obsHwnd) {
  if (obsPid == 0) return true;
  if (obsPid != targetPid) return false;
  if (targetHwnd != 0 && obsHwnd != 0 && targetHwnd != obsHwnd) return false;
  return true;
}

struct ScopedWinSignalCheckOutcome {
  bool ok = false;
  std::string errorCode;
  std::string error;
  uint64_t checkedSeq = 0;
  uint64_t checkedOverflowGen = 0;
  uint64_t checkedOverflowSeq = 0;
};

ScopedWinSignalCheckOutcome CheckUnconsumedTakeoverSignalsForScopedOpWin(
    DWORD targetPid,
    uint64_t targetHwnd,
    uint64_t baselineSignalSeq,
    uint64_t baselineMonitorGen) {
  ScopedWinSignalCheckOutcome out;
  TakeoverSignalStore* store = GetTakeoverSignalStore();
  std::lock_guard<std::mutex> rlk(store->resolveMu);
  DrainRawTakeoverSignalsLocked(store);
  const uint64_t activeGen = gActiveWatchGen.load(std::memory_order_acquire);
  if (baselineMonitorGen == 0 || activeGen != baselineMonitorGen || store->activeGen != baselineMonitorGen) {
    out.errorCode = "takeover_signal_evidence_inconsistent";
    out.error = "Windows takeover watch generation changed or became inactive before scoped UIA dispatch.";
    return out;
  }
  const uint64_t rawOvGen = gRawRingOverflowGen.load(std::memory_order_acquire);
  const uint64_t rawOvSeq = gRawRingOverflowSeq.load(std::memory_order_acquire);
  const uint64_t prod = gProducerState.load(std::memory_order_acquire);
  const uint64_t prodSeq = (UnpackGen(prod) == activeGen) ? UnpackSeq(prod) : 0;
  const uint64_t latestSeq = std::max(store->latestResolvedSeq, prodSeq);
  if (baselineSignalSeq > latestSeq) {
    out.errorCode = "takeover_signal_evidence_inconsistent";
    out.error = "Windows takeover signal cursor exceeded native sequence before scoped UIA dispatch.";
    return out;
  }
  if ((rawOvGen == activeGen && rawOvSeq > baselineSignalSeq) ||
      (!store->resolved.empty() && store->resolved.front().seq > (baselineSignalSeq + 1)) ||
      (store->resolved.empty() && store->latestResolvedSeq > baselineSignalSeq)) {
    out.errorCode = "takeover_signal_overflow";
    out.error = "Windows takeover signal queue overflowed before scoped UIA dispatch; aborting conservatively.";
    return out;
  }
  uint64_t expectedNext = baselineSignalSeq + 1;
  uint64_t maxChecked = baselineSignalSeq;
  for (const auto& s : store->resolved) {
    if (s.monitorGen != baselineMonitorGen) {
      out.errorCode = "takeover_signal_evidence_inconsistent";
      out.error = "Windows takeover signal generation mismatch before scoped UIA dispatch.";
      return out;
    }
    if (s.seq <= baselineSignalSeq) continue;
    if (s.seq != expectedNext) {
      out.errorCode = "takeover_signal_evidence_inconsistent";
      out.error = "Windows takeover signal sequence gap before scoped UIA dispatch.";
      return out;
    }
    expectedNext += 1;
    maxChecked = s.seq;
    if (s.kind == 4 && !s.eventTimeTargetProven) {
      out.errorCode = "human_keyboard_conservative_pause";
      out.error = "Windows keyboard input lacked event-time foreground proof (e.g. RawInput fallback); conservatively paused.";
      return out;
    }
    if (!s.eventTimeTargetProven) {
      out.errorCode = "pointer_target_window_unknown";
      out.error = "Unconsumed physical input lacked proven event-time target window prior to Windows UIA dispatch.";
      return out;
    }
    if (!s.fgValid || s.fgAmbiguous || s.fgPid == 0) {
      out.errorCode = "foreground_window_unavailable";
      out.error = "Event-time foreground window identity was unavailable during pending takeover signal.";
      return out;
    }
    if (DoesSignalWindowCollideTargetWin(targetPid, targetHwnd, s.fgPid, s.fgWindowId)) {
      out.errorCode = "human_window_priority";
      out.error = "Unconsumed physical input targeted this window (event-time foreground) prior to Windows UIA dispatch.";
      return out;
    }
    if (s.hasPointerHit) {
      if (!s.hitValid || s.hitAmbiguous || s.hitPid == 0) {
        out.errorCode = "pointer_target_window_unknown";
        out.error = "Unconsumed physical pointer signal had unknown/ambiguous target window prior to Windows UIA dispatch.";
        return out;
      }
      if (DoesSignalWindowCollideTargetWin(targetPid, targetHwnd, s.hitPid, s.hitWindowId)) {
        out.errorCode = "human_window_priority";
        out.error = "Unconsumed physical click/scroll hit this window prior to Windows UIA dispatch.";
        return out;
      }
    }
  }
  out.ok = true;
  out.checkedSeq = maxChecked;
  out.checkedOverflowGen = rawOvGen;
  out.checkedOverflowSeq = rawOvSeq;
  return out;
}

void RecordOwnInjectionPoint(double physX, double physY) {
  gLastInjectedX.store(physX, std::memory_order_relaxed);
  gLastInjectedY.store(physY, std::memory_order_relaxed);
  gLastInjectedAtMs.store(NowMs(), std::memory_order_release);
}

void MapPhysicalToVirtualAbsolute(double physX, double physY, LONG* outDx, LONG* outDy) {
  const int vLeft = GetSystemMetrics(SM_XVIRTUALSCREEN);
  const int vTop = GetSystemMetrics(SM_YVIRTUALSCREEN);
  const int vWidth = std::max(1, GetSystemMetrics(SM_CXVIRTUALSCREEN));
  const int vHeight = std::max(1, GetSystemMetrics(SM_CYVIRTUALSCREEN));

  const double nx = (physX - static_cast<double>(vLeft)) * 65535.0 / std::max(1.0, static_cast<double>(vWidth - 1));
  const double ny = (physY - static_cast<double>(vTop)) * 65535.0 / std::max(1.0, static_cast<double>(vHeight - 1));
  *outDx = static_cast<LONG>(std::clamp(std::llround(nx), 0LL, 65535LL));
  *outDy = static_cast<LONG>(std::clamp(std::llround(ny), 0LL, 65535LL));
}

struct SendInputsOutcome {
  bool ok = false;
  UINT sent = 0;
};

SendInputsOutcome SendInputsCheckedEx(std::vector<INPUT>& inputs, EchoMode echoMode = EchoMode::None) {
  if (inputs.empty()) return SendInputsOutcome{true, 0};
  for (auto& in : inputs) {
    if (in.type == INPUT_MOUSE) {
      in.mi.dwExtraInfo = gEventMagic;
    } else if (in.type == INPUT_KEYBOARD) {
      in.ki.dwExtraInfo = gEventMagic;
    }
  }
  auto* counter = (echoMode == EchoMode::Keyboard) ? &gKeyOwnEchoCount : &gMouseOwnEchoCount;
  const uint64_t echoBefore = (echoMode != EchoMode::None) ? counter->load(std::memory_order_acquire) : 0;

  UINT sent = SendInput(static_cast<UINT>(inputs.size()), inputs.data(), sizeof(INPUT));
  if (sent != inputs.size()) {
    return SendInputsOutcome{false, sent};
  }

  // In daemon mode, verify the specific WH_MOUSE_LL or WH_KEYBOARD_LL hook echoed our dwExtraInfo
  // to detect Windows 7+ silent LowLevelHooksTimeout unhooking independently per hook type.
  if (echoMode != EchoMode::None &&
      gDaemonMode.load(std::memory_order_acquire) &&
      gHooksInstalled.load(std::memory_order_acquire)) {
    const int64_t start = NowMs();
    while (counter->load(std::memory_order_acquire) == echoBefore && (NowMs() - start) < kOwnEchoTimeoutMs) {
      Sleep(2);
    }
    if (counter->load(std::memory_order_acquire) == echoBefore) {
      // Do NOT falsely poison listener as permanently faulted if foreground window is UIPI-elevated
      // or interactive desktop just locked (SendInput to elevated window can be silently dropped).
      if (!IsInputDesktopAccessible() || IsTargetWindowUipiBlocked(GetForegroundWindow())) {
        return SendInputsOutcome{false, sent};
      }
      gMonitorLifecycleSeq.fetch_add(1, std::memory_order_acq_rel);
      gActiveWatchGen.store(0, std::memory_order_release);
      gNextTakeoverGen.fetch_add(1, std::memory_order_acq_rel);
      gFaultListenerLost.store(true, std::memory_order_release);
      gControlEpoch.fetch_add(1, std::memory_order_acq_rel);
      gCancelRequested.store(true, std::memory_order_release);
      return SendInputsOutcome{false, sent};
    }
  }
  return SendInputsOutcome{true, sent};
}

bool SendInputsChecked(std::vector<INPUT>& inputs, EchoMode echoMode = EchoMode::None) {
  return SendInputsCheckedEx(inputs, echoMode).ok;
}

void AppendMouseMove(std::vector<INPUT>& inputs, double physX, double physY) {
  LONG dx = 0;
  LONG dy = 0;
  MapPhysicalToVirtualAbsolute(physX, physY, &dx, &dy);
  RecordOwnInjectionPoint(physX, physY);
  INPUT in{};
  in.type = INPUT_MOUSE;
  in.mi.dx = dx;
  in.mi.dy = dy;
  in.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
  in.mi.dwExtraInfo = gEventMagic;
  inputs.push_back(in);
}

bool IsExtendedVk(WORD vk) {
  switch (vk) {
    case VK_LEFT:
    case VK_RIGHT:
    case VK_UP:
    case VK_DOWN:
    case VK_HOME:
    case VK_END:
    case VK_PRIOR:
    case VK_NEXT:
    case VK_INSERT:
    case VK_DELETE:
    case VK_LWIN:
    case VK_RWIN:
      return true;
    default:
      return false;
  }
}

void AppendVk(std::vector<INPUT>& inputs, WORD vk, bool up) {
  INPUT in{};
  in.type = INPUT_KEYBOARD;
  in.ki.wVk = vk;
  in.ki.wScan = static_cast<WORD>(MapVirtualKeyW(vk, MAPVK_VK_TO_VSC));
  in.ki.dwFlags = (up ? KEYEVENTF_KEYUP : 0) | (IsExtendedVk(vk) ? KEYEVENTF_EXTENDEDKEY : 0);
  in.ki.dwExtraInfo = gEventMagic;
  inputs.push_back(in);
}

std::vector<std::pair<uint32_t, WORD>> ModifierEntriesForMask(uint32_t mask) {
  std::vector<std::pair<uint32_t, WORD>> entries;
  if (mask & kModWin) entries.push_back({kModWin, VK_LWIN});
  if (mask & kModCtrl) entries.push_back({kModCtrl, VK_CONTROL});
  if (mask & kModAlt) entries.push_back({kModAlt, VK_MENU});
  if (mask & kModShift) entries.push_back({kModShift, VK_SHIFT});
  return entries;
}

// Track modifier press/release accurately:
// - On down: if SendInput injects 0 events (e.g. UIPI block), roll back that bit so no phantom dirty ledger remains.
// - On up: ONLY clear each modifier bit from gLedger if SendInputsChecked succeeds!
bool SendModifiersDownTracked(uint32_t mask, EchoMode echoMode) {
  const auto entries = ModifierEntriesForMask(mask);
  for (size_t i = 0; i < entries.size(); ++i) {
    gLedger.modifiersMask |= entries[i].first;
    std::vector<INPUT> in;
    AppendVk(in, entries[i].second, false);
    const SendInputsOutcome out = SendInputsCheckedEx(in, i == 0 ? echoMode : EchoMode::None);
    if (!out.ok) {
      if (out.sent == 0) {
        gLedger.modifiersMask &= ~entries[i].first;
      }
      return false;
    }
  }
  return true;
}

bool SendModifiersUpTracked(uint32_t mask) {
  const auto entries = ModifierEntriesForMask(mask);
  bool allOk = true;
  for (auto it = entries.rbegin(); it != entries.rend(); ++it) {
    if ((gLedger.modifiersMask & it->first) == 0) continue;
    std::vector<INPUT> in;
    AppendVk(in, it->second, true);
    if (SendInputsChecked(in, EchoMode::None)) {
      gLedger.modifiersMask &= ~it->first;
    } else {
      allOk = false;
    }
  }
  return allOk;
}

struct ReleaseReport {
  std::vector<std::string> released;
  bool incomplete = false;
};

ReleaseReport EmergencyReleaseLedgerLocked() {
  ReleaseReport rep;
  if (gLedger.vkCodes.empty() && gLedger.mouseButtonsMask == 0 && gLedger.modifiersMask == 0) {
    return rep;
  }

  // 1. Release regular keys in reverse order; keep any failed key in gLedger for retry
  std::vector<WORD> remainingKeys;
  for (auto it = gLedger.vkCodes.rbegin(); it != gLedger.vkCodes.rend(); ++it) {
    std::vector<INPUT> in;
    AppendVk(in, *it, true);
    if (SendInputsChecked(in, EchoMode::None)) {
      rep.released.push_back("key:" + std::to_string(static_cast<int>(*it)));
    } else {
      remainingKeys.push_back(*it);
      rep.incomplete = true;
    }
  }
  std::reverse(remainingKeys.begin(), remainingKeys.end());
  gLedger.vkCodes = std::move(remainingKeys);

  // 2. Release held mouse buttons WITHOUT moving cursor (button-only flags never yank pointer)
  const struct { uint32_t bit; DWORD upFlag; const char* name; } kBtns[] = {
      {kBtnLeft, MOUSEEVENTF_LEFTUP, "mouse:left"},
      {kBtnRight, MOUSEEVENTF_RIGHTUP, "mouse:right"},
      {kBtnMiddle, MOUSEEVENTF_MIDDLEUP, "mouse:middle"},
  };
  for (const auto& b : kBtns) {
    if (gLedger.mouseButtonsMask & b.bit) {
      std::vector<INPUT> in;
      INPUT u{};
      u.type = INPUT_MOUSE;
      u.mi.dwFlags = b.upFlag;
      u.mi.dwExtraInfo = gEventMagic;
      in.push_back(u);
      if (SendInputsChecked(in, EchoMode::None)) {
        rep.released.push_back(b.name);
        gLedger.mouseButtonsMask &= ~b.bit;
      } else {
        rep.incomplete = true;
      }
    }
  }

  // 3. Release held modifiers in reverse order; only clear bits that actually succeeded
  if (gLedger.modifiersMask != 0) {
    const uint32_t beforeMods = gLedger.modifiersMask;
    const bool modsOk = SendModifiersUpTracked(beforeMods);
    const uint32_t cleared = beforeMods & ~gLedger.modifiersMask;
    if (cleared & kModShift) rep.released.push_back("modifier:shift");
    if (cleared & kModAlt) rep.released.push_back("modifier:alt");
    if (cleared & kModCtrl) rep.released.push_back("modifier:ctrl");
    if (cleared & kModWin) rep.released.push_back("modifier:cmd");
    if (!modsOk) rep.incomplete = true;
  }

  return rep;
}

// ---- Daemon Monitor Hooks & Raw Input (<20us atomic-only) ----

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
}

LRESULT CALLBACK LowLevelMouseProc(int nCode, WPARAM wParam, LPARAM lParam) {
  if (nCode == HC_ACTION && lParam != 0) {
    const auto* ms = reinterpret_cast<const MSLLHOOKSTRUCT*>(lParam);
    if (ms->dwExtraInfo == gEventMagic) {
      gLastOwnEchoMs.store(NowMs(), std::memory_order_release);
      gMouseOwnEchoCount.fetch_add(1, std::memory_order_release);
      // Keep physical cursor baseline synchronized with our own tagged mouse events
      gLastPhysMouseX.store(static_cast<double>(ms->pt.x), std::memory_order_relaxed);
      gLastPhysMouseY.store(static_cast<double>(ms->pt.y), std::memory_order_relaxed);
      return CallNextHookEx(nullptr, nCode, wParam, lParam);
    }

    // Count ALL external mouse events lock-free BEFORE any preemption distance/threshold check (zero threshold change).
    if (wParam == WM_MOUSEMOVE ||
        wParam == WM_LBUTTONDOWN || wParam == WM_LBUTTONUP ||
        wParam == WM_RBUTTONDOWN || wParam == WM_RBUTTONUP ||
        wParam == WM_MBUTTONDOWN || wParam == WM_MBUTTONUP ||
        wParam == WM_XBUTTONDOWN || wParam == WM_XBUTTONUP ||
        wParam == WM_MOUSEWHEEL || wParam == WM_MOUSEHWHEEL) {
      gExternalMouseEventCount.fetch_add(1, std::memory_order_relaxed);
    }

    if (wParam == WM_LBUTTONDOWN || wParam == WM_RBUTTONDOWN || wParam == WM_MBUTTONDOWN || wParam == WM_XBUTTONDOWN) {
      const double px = static_cast<double>(ms->pt.x);
      const double py = static_cast<double>(ms->pt.y);
      gLastPhysMouseX.store(px, std::memory_order_relaxed);
      gLastPhysMouseY.store(py, std::memory_order_relaxed);
      gLastHookMouseBtnOrWheelMs.store(NowMs(), std::memory_order_release);
      bool fgOk = false;
      DWORD fgPid = 0;
      uint64_t fgWid = 0;
      CaptureEventTimeForegroundFast(&fgOk, &fgPid, &fgWid);
      PushCriticalTakeoverSignalFromHook(2, true, px, py, fgOk, fgPid, fgWid);
      RecordUserPreemption(2, kMousePreemptCooldownMs);
    } else if (wParam == WM_MOUSEWHEEL || wParam == WM_MOUSEHWHEEL) {
      const double px = static_cast<double>(ms->pt.x);
      const double py = static_cast<double>(ms->pt.y);
      gLastPhysMouseX.store(px, std::memory_order_relaxed);
      gLastPhysMouseY.store(py, std::memory_order_relaxed);
      gLastHookMouseBtnOrWheelMs.store(NowMs(), std::memory_order_release);
      bool fgOk = false;
      DWORD fgPid = 0;
      uint64_t fgWid = 0;
      CaptureEventTimeForegroundFast(&fgOk, &fgPid, &fgWid);
      PushCriticalTakeoverSignalFromHook(3, true, px, py, fgOk, fgPid, fgWid);
      RecordUserPreemption(3, kMousePreemptCooldownMs);
    } else if (wParam == WM_MOUSEMOVE) {
      const double px = static_cast<double>(ms->pt.x);
      const double py = static_cast<double>(ms->pt.y);
      const int64_t now = NowMs();
      const int64_t injAt = gLastInjectedAtMs.load(std::memory_order_acquire);
      const double injX = gLastInjectedX.load(std::memory_order_relaxed);
      const double injY = gLastInjectedY.load(std::memory_order_relaxed);

      // Ignore ONLY sub-1.5px rounding echo right at our just-injected point
      if ((now - injAt) <= kOwnInjectAlignWindowMs &&
          std::hypot(px - injX, py - injY) < kOwnInjectAlignIgnorePx) {
        gLastPhysMouseX.store(px, std::memory_order_relaxed);
        gLastPhysMouseY.store(py, std::memory_order_relaxed);
        return CallNextHookEx(nullptr, nCode, wParam, lParam);
      }

      const double prevX = gLastPhysMouseX.load(std::memory_order_relaxed);
      const double prevY = gLastPhysMouseY.load(std::memory_order_relaxed);
      gLastPhysMouseX.store(px, std::memory_order_relaxed);
      gLastPhysMouseY.store(py, std::memory_order_relaxed);

      if (std::isfinite(prevX) && std::isfinite(prevY)) {
        const double dx = px - prevX;
        const double dy = py - prevY;
        const double stepDist = std::hypot(dx, dy);

        if (gInjectionActive.load(std::memory_order_acquire) && stepDist >= 1.0) {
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
        const double thresh = gInjectionActive.load(std::memory_order_acquire)
                                  ? kActiveInjectPreemptThresholdPx
                                  : kMouseMovePreemptThresholdPx;
        if (stepDist >= thresh || accumDist >= thresh) {
          gPhysAccumDx.store(0.0, std::memory_order_relaxed);
          gPhysAccumDy.store(0.0, std::memory_order_relaxed);
          gPhysAccumWindowStartMs.store(0, std::memory_order_relaxed);
          RecordUserPreemption(1, kMousePreemptCooldownMs);
        }
      }
    }
  }
  return CallNextHookEx(nullptr, nCode, wParam, lParam);
}

LRESULT CALLBACK LowLevelKeyboardProc(int nCode, WPARAM wParam, LPARAM lParam) {
  if (nCode == HC_ACTION && lParam != 0) {
    const auto* kb = reinterpret_cast<const KBDLLHOOKSTRUCT*>(lParam);
    if (kb->dwExtraInfo == gEventMagic) {
      gLastOwnEchoMs.store(NowMs(), std::memory_order_release);
      gKeyOwnEchoCount.fetch_add(1, std::memory_order_release);
      return CallNextHookEx(nullptr, nCode, wParam, lParam);
    }
    if (wParam == WM_KEYDOWN || wParam == WM_SYSKEYDOWN || wParam == WM_KEYUP || wParam == WM_SYSKEYUP) {
      gLastHookKeyMs.store(NowMs(), std::memory_order_release);
      bool fgOk = false;
      DWORD fgPid = 0;
      uint64_t fgWid = 0;
      CaptureEventTimeForegroundFast(&fgOk, &fgPid, &fgWid);
      PushCriticalTakeoverSignalFromHook(4, false, 0.0, 0.0, fgOk, fgPid, fgWid);
      RecordUserPreemption(4, kKeyPreemptCooldownMs);
    }
  }
  return CallNextHookEx(nullptr, nCode, wParam, lParam);
}

LRESULT CALLBACK RawInputWndProc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
  if (msg == WM_INPUT) {
    alignas(8) BYTE buf[128];
    UINT size = sizeof(buf);
    if (GetRawInputData(reinterpret_cast<HRAWINPUT>(lParam), RID_INPUT, buf, &size, sizeof(RAWINPUTHEADER)) != static_cast<UINT>(-1)) {
      const auto* raw = reinterpret_cast<const RAWINPUT*>(buf);
      // Only trust non-NULL hDevice in Raw Input fallback so synthetic SendInput never self-triggers;
      // Precision Touchpad (hDevice == NULL) continues to be handled by WH_MOUSE_LL.
      if (raw->header.hDevice != nullptr) {
        if (raw->header.dwType == RIM_TYPEKEYBOARD) {
          if ((raw->data.keyboard.Flags & RI_KEY_BREAK) == 0) {
            if ((NowMs() - gLastHookKeyMs.load(std::memory_order_acquire)) > 20) {
              // RawInput fallback is asynchronous WM_INPUT -> no synchronous event-time foreground proof (fail-closed!)
              PushCriticalTakeoverSignalFromHook(4, false, 0.0, 0.0, false, 0, 0);
            }
            RecordUserPreemption(4, kKeyPreemptCooldownMs);
          }
        } else if (raw->header.dwType == RIM_TYPEMOUSE) {
          const auto& m = raw->data.mouse;
          if (m.usButtonFlags & (RI_MOUSE_LEFT_BUTTON_DOWN | RI_MOUSE_RIGHT_BUTTON_DOWN | RI_MOUSE_MIDDLE_BUTTON_DOWN)) {
            if ((NowMs() - gLastHookMouseBtnOrWheelMs.load(std::memory_order_acquire)) > 20) {
              // RawInput relative mouse lacks exact screen hit coordinates -> fail-closed (hasPoint=false)
              PushCriticalTakeoverSignalFromHook(2, false, 0.0, 0.0, false, 0, 0);
            }
            RecordUserPreemption(2, kMousePreemptCooldownMs);
          } else if (m.usButtonFlags & (RI_MOUSE_WHEEL | RI_MOUSE_HWHEEL)) {
            if ((NowMs() - gLastHookMouseBtnOrWheelMs.load(std::memory_order_acquire)) > 20) {
              PushCriticalTakeoverSignalFromHook(3, false, 0.0, 0.0, false, 0, 0);
            }
            RecordUserPreemption(3, kMousePreemptCooldownMs);
          } else if (m.usFlags & MOUSE_MOVE_ABSOLUTE) {
            // Absolute HID device (RDP / VM / touchscreen / tablet): compare delta against previous absolute coord
            const double ax = static_cast<double>(m.lLastX);
            const double ay = static_cast<double>(m.lLastY);
            if (gHasRawAbsBaseline) {
              const double dist = std::hypot(ax - gLastRawAbsX, ay - gLastRawAbsY);
              if (dist >= kRawAbsolutePreemptThreshold) {
                if (gInjectionActive.load(std::memory_order_acquire)) {
                  gAnyPhysicalMouseDeltaDuringAction.store(true, std::memory_order_release);
                }
                RecordUserPreemption(1, kMousePreemptCooldownMs);
              }
            }
            gLastRawAbsX = ax;
            gLastRawAbsY = ay;
            gHasRawAbsBaseline = true;
          } else {
            // Relative hardware mouse: accumulate counts in a 120ms sliding window so 500/1000Hz mice trigger reliably
            const int64_t now = NowMs();
            const double dx = static_cast<double>(m.lLastX);
            const double dy = static_cast<double>(m.lLastY);
            if (dx != 0.0 || dy != 0.0) {
              if (gInjectionActive.load(std::memory_order_acquire)) {
                gAnyPhysicalMouseDeltaDuringAction.store(true, std::memory_order_release);
              }
              if (gRawRelWindowStartMs > 0 && (now - gRawRelWindowStartMs) <= kPhysAccumWindowMs) {
                gRawRelAccumDx += dx;
                gRawRelAccumDy += dy;
              } else {
                gRawRelWindowStartMs = now;
                gRawRelAccumDx = dx;
                gRawRelAccumDy = dy;
              }
              const double thresh = gInjectionActive.load(std::memory_order_acquire)
                                        ? kActiveInjectPreemptThresholdPx
                                        : kMouseMovePreemptThresholdPx;
              if (std::hypot(gRawRelAccumDx, gRawRelAccumDy) >= thresh) {
                gRawRelAccumDx = 0.0;
                gRawRelAccumDy = 0.0;
                gRawRelWindowStartMs = 0;
                RecordUserPreemption(1, kMousePreemptCooldownMs);
              }
            }
          }
        }
      }
    }
    return 0;
  }
  if (msg == WM_TIMER) {
    gMonitorHeartbeatMs.store(NowMs(), std::memory_order_release);
    return 0;
  }
  return DefWindowProcW(hwnd, msg, wParam, lParam);
}

bool IsDaemonListenerHealthy() {
  if (!gDaemonMode.load(std::memory_order_acquire)) return true;
  if (!gMonitorRunning.load(std::memory_order_acquire)) return false;
  if (!gHooksInstalled.load(std::memory_order_acquire)) return false;
  if (gFaultListenerLost.load(std::memory_order_acquire)) return false;
  if ((NowMs() - gMonitorHeartbeatMs.load(std::memory_order_acquire)) > kHeartbeatMaxAgeMs) return false;
  return true;
}

// Strict listener health for pointerObservation: REQUIRES active daemon mode + installed WH_MOUSE_LL hooks.
bool IsDaemonListenerHealthyForObservation() {
  if (!gDaemonMode.load(std::memory_order_acquire)) return false;
  if (!gMonitorRunning.load(std::memory_order_acquire)) return false;
  if (!gHooksInstalled.load(std::memory_order_acquire)) return false;
  if (gFaultListenerLost.load(std::memory_order_acquire)) return false;
  if ((NowMs() - gMonitorHeartbeatMs.load(std::memory_order_acquire)) > kHeartbeatMaxAgeMs) return false;
  return true;
}

bool TrySampleCursorPosDirect(double* outX, double* outY) {
  if (!outX || !outY) return false;
  POINT pt{0, 0};
  if (!GetCursorPos(&pt)) return false;
  const double x = static_cast<double>(pt.x);
  const double y = static_cast<double>(pt.y);
  if (!std::isfinite(x) || !std::isfinite(y)) return false;
  *outX = x;
  *outY = y;
  return true;
}

struct PointerObservationData {
  bool valid = false;
  bool windowComplete = false;
  std::vector<std::string> invalidReasons;
  uint64_t externalMouseEvents = 0;
  uint64_t ownMouseEchoEvents = 0;
  uint64_t controlEpochDelta = 0;
  double netCursorDisplacement = 0.0;
};

void PushUniqueReason(std::vector<std::string>* reasons, const std::string& reason) {
  if (!reasons || reason.empty()) return;
  if (std::find(reasons->begin(), reasons->end(), reason) == reasons->end()) {
    reasons->push_back(reason);
  }
}

PointerObservationData MakeInvalidPointerObservation(const std::vector<std::string>& reasons) {
  PointerObservationData po;
  po.valid = false;
  po.windowComplete = false;
  for (const auto& reason : reasons) {
    PushUniqueReason(&po.invalidReasons, reason);
  }
  if (po.invalidReasons.empty()) {
    po.invalidReasons.push_back("window_incomplete");
  }
  return po;
}

std::string MapCheckboxErrorCodeToPointerReason(const std::string& errorCode) {
  if (errorCode == "input_desktop_unavailable" || errorCode == "uipi_elevated_target") return "permission_missing";
  if (errorCode == "input_listener_unavailable") {
    return gFaultListenerLost.load(std::memory_order_acquire) ? "listener_faulted" : "listener_unhealthy";
  }
  if (errorCode == "operation_timeout") return "timeout";
  if (errorCode == "cancelled" || errorCode == "interrupted_by_user") return "cancelled";
  if (errorCode == "helper_exception") return "exception";
  return "window_incomplete";
}

std::string SerializePointerObservationJson(const PointerObservationData& po) {
  std::ostringstream oss;
  oss << "{\"version\":1"
      << ",\"observationValid\":" << (po.valid ? "true" : "false")
      << ",\"windowComplete\":" << (po.windowComplete ? "true" : "false")
      << ",\"invalidReasons\":" << MakeStringArrayJson(po.invalidReasons);
  if (po.valid) {
    oss << ",\"observedExternalMouseEvents\":" << po.externalMouseEvents
        << ",\"observedOwnMouseEchoEvents\":" << po.ownMouseEchoEvents
        << ",\"controlEpochDelta\":" << po.controlEpochDelta
        << ",\"netCursorDisplacement\":" << std::fixed << std::setprecision(3) << po.netCursorDisplacement;
  } else {
    oss << ",\"observedExternalMouseEvents\":null"
        << ",\"observedOwnMouseEchoEvents\":null"
        << ",\"controlEpochDelta\":null"
        << ",\"netCursorDisplacement\":null";
  }
  oss << "}";
  return oss.str();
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
    Sleep(static_cast<DWORD>(step));
    remaining -= step;
  }
  return !IsInjectionAborted(myEpoch);
}

bool CanSafelyRestoreCursor(uint64_t myEpoch, double expectedEndX, double expectedEndY) {
  if (IsInjectionAborted(myEpoch)) return false;
  if (gAnyPhysicalMouseDeltaDuringAction.load(std::memory_order_acquire)) return false;
  POINT cur{0, 0};
  if (!GetCursorPos(&cur)) return false;
  if (std::hypot(static_cast<double>(cur.x) - expectedEndX, static_cast<double>(cur.y) - expectedEndY) > 4.0) {
    return false;
  }
  return true;
}

bool DecodeBase64(const std::string& input, std::string* out) {
  static constexpr int8_t kTable[256] = {
      -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
      -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
      -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,62,-1,-1,-1,63,
      52,53,54,55,56,57,58,59,60,61,-1,-1,-1,-1,-1,-1,
      -1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9,10,11,12,13,14,
      15,16,17,18,19,20,21,22,23,24,25,-1,-1,-1,-1,-1,
      -1,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,
      41,42,43,44,45,46,47,48,49,50,51,-1,-1,-1,-1,-1,
      -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
      -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
      -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
      -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
      -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
      -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
      -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
      -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
  };
  out->clear();
  uint32_t val = 0;
  int valb = -8;
  for (unsigned char c : input) {
    if (c == '=' || c == '\r' || c == '\n' || c == ' ') continue;
    int8_t d = kTable[c];
    if (d == -1) return false;
    val = (val << 6) + static_cast<uint32_t>(d);
    valb += 6;
    if (valb >= 0) {
      out->push_back(static_cast<char>((val >> valb) & 0xFF));
      valb -= 8;
    }
  }
  return true;
}

std::string MakeErrorJson(const std::string& code, const std::string& message, const std::string& extra = "") {
  std::ostringstream oss;
  oss << "{\"ok\":false,\"errorCode\":\"" << JsonEscape(code) << "\",\"error\":\"" << JsonEscape(message)
      << "\",\"controlEpoch\":" << gControlEpoch.load(std::memory_order_acquire);
  if (!extra.empty()) oss << "," << extra;
  oss << "}";
  return oss.str();
}

std::string MakeAbortJson(uint64_t myEpoch, const ReleaseReport& rep) {
  const int64_t now = NowMs();
  const int64_t until = gPreemptedUntilMs.load(std::memory_order_acquire);
  const int64_t retryAfter = until > now ? (until - now) : 0;
  std::ostringstream extra;
  extra << "\"releasedInputs\":" << MakeStringArrayJson(rep.released)
        << ",\"releaseIncomplete\":" << (rep.incomplete ? "true" : "false");
  if (gFaultListenerLost.load(std::memory_order_acquire)) {
    return MakeErrorJson("input_listener_unavailable",
                         "Windows physical input hook lost (possible LowLevelHooksTimeout silent removal); halted fail-closed.",
                         extra.str());
  }
  if (gControlEpoch.load(std::memory_order_acquire) != myEpoch && retryAfter > 0) {
    extra << ",\"retryAfterMs\":" << retryAfter
          << ",\"preemptKind\":\"" << PreemptKindToString(gLastPreemptKind.load(std::memory_order_acquire)) << "\"";
    return MakeErrorJson("interrupted_by_user",
                         "Physical user mouse/keyboard input detected; AI control yielded and released all held inputs.",
                         extra.str());
  }
  return MakeErrorJson("cancelled", "Desktop control operation was cancelled and all held inputs were released.", extra.str());
}

std::atomic<int> gActiveUiaWorkers{0};

std::string PreflightDaemonCheck(bool skipUiaWorkerCheck = false) {
  if (!skipUiaWorkerCheck && gActiveUiaWorkers.load(std::memory_order_acquire) >= 1) {
    return MakeErrorJson("control_busy", "A direct UIA operation is still draining; refusing concurrent desktop control.");
  }
  if (!IsInputDesktopAccessible()) {
    return MakeErrorJson("input_desktop_unavailable", "Windows interactive input desktop is locked or unavailable.");
  }
  if (gDaemonMode.load(std::memory_order_acquire)) {
    if (!IsDaemonListenerHealthy()) {
      return MakeErrorJson("input_listener_unavailable",
                           "Windows physical input listener is unavailable or faulted; failing closed.");
    }
    const int64_t now = NowMs();
    const int64_t until = gPreemptedUntilMs.load(std::memory_order_acquire);
    if (until > now) {
      std::ostringstream extra;
      extra << "\"retryAfterMs\":" << (until - now)
            << ",\"preemptKind\":\"" << PreemptKindToString(gLastPreemptKind.load(std::memory_order_acquire)) << "\"";
      return MakeErrorJson("user_cooldown_active",
                           "User recently operated physical mouse/keyboard; waiting for cooldown.",
                           extra.str());
    }
  }
  return "";
}

std::string BuildStatusJson() {
  DWORD pid = GetCurrentProcessId();
  DWORD sessionId = 0;
  ProcessIdToSessionId(pid, &sessionId);
  POINT pt{0, 0};
  GetCursorPos(&pt);

  const int vLeft = GetSystemMetrics(SM_XVIRTUALSCREEN);
  const int vTop = GetSystemMetrics(SM_YVIRTUALSCREEN);
  const int vWidth = std::max(1, GetSystemMetrics(SM_CXVIRTUALSCREEN));
  const int vHeight = std::max(1, GetSystemMetrics(SM_CYVIRTUALSCREEN));

  const bool elevated = IsCurrentProcessElevated();
  const bool desktopOk = IsInputDesktopAccessible();
  const bool fgElevated = desktopOk ? IsWindowProcessElevated(GetForegroundWindow()) : false;
  const ForegroundWindowInfo fg = desktopOk ? QueryForegroundWindow() : ForegroundWindowInfo{};

  const int64_t now = NowMs();
  const int64_t until = gPreemptedUntilMs.load(std::memory_order_acquire);
  const int64_t cooldownMs = until > now ? (until - now) : 0;
  const uint64_t mouseEcho = gMouseOwnEchoCount.load(std::memory_order_relaxed);
  const uint64_t keyEcho = gKeyOwnEchoCount.load(std::memory_order_relaxed);

  std::ostringstream oss;
  oss << "{\"ok\":true,\"platform\":\"win32\""
      << ",\"pid\":" << pid
      << ",\"sessionId\":" << sessionId
      << ",\"elevated\":" << (elevated ? "true" : "false")
      << ",\"foregroundElevated\":" << (fgElevated ? "true" : "false")
      << ",\"inputDesktopAccessible\":" << (desktopOk ? "true" : "false")
      << ",\"cursorX\":" << pt.x
      << ",\"cursorY\":" << pt.y
      << ",\"virtualLeft\":" << vLeft
      << ",\"virtualTop\":" << vTop
      << ",\"virtualWidth\":" << vWidth
      << ",\"virtualHeight\":" << vHeight
      << ",\"daemonMode\":" << (gDaemonMode.load(std::memory_order_acquire) ? "true" : "false")
      << ",\"listenerHealthy\":" << (IsDaemonListenerHealthy() ? "true" : "false")
      << ",\"hooksInstalled\":" << (gHooksInstalled.load(std::memory_order_acquire) ? "true" : "false")
      << ",\"rawInputInstalled\":" << (gRawInputInstalled.load(std::memory_order_acquire) ? "true" : "false")
      << ",\"faultListenerLost\":" << (gFaultListenerLost.load(std::memory_order_acquire) ? "true" : "false")
      << ",\"controlEpoch\":" << gControlEpoch.load(std::memory_order_acquire)
      << ",\"cooldownRemainingMs\":" << cooldownMs
      << ",\"lastPreemptAtMs\":" << gLastPreemptWallMs.load(std::memory_order_relaxed)
      << ",\"lastPreemptKind\":\"" << PreemptKindToString(gLastPreemptKind.load(std::memory_order_acquire)) << "\""
      << ",\"mouseOwnEchoCount\":" << mouseEcho
      << ",\"keyOwnEchoCount\":" << keyEcho
      << ",\"ownEchoCount\":" << (mouseEcho + keyEcho)
      << ",\"monitorGen\":" << gMonitorLifecycleSeq.load(std::memory_order_acquire)
      << ",\"activeWatchGen\":" << gActiveWatchGen.load(std::memory_order_acquire)
      << ",\"directUiCheckboxSupported\":true"
      << ",\"scopedDirectUiSupported\":true"
      << ",\"scopedTakeoverSignalsSupported\":true"
      << ",\"keyboardEventTimeTargetProven\":" << (gHooksInstalled.load(std::memory_order_acquire) ? "true" : "false")
      << ",\"foregroundWindow\":" << ForegroundWindowJson(fg)
      << "}";
  return oss.str();
}

// ---- Public Windows UIA Direct Checkbox Set-by-Target-State (No SendInput / No Fallback) ----

template <typename T>
struct ComPtr {
  T* ptr = nullptr;
  ComPtr() = default;
  explicit ComPtr(T* p) : ptr(p) {}
  ComPtr(const ComPtr&) = delete;
  ComPtr& operator=(const ComPtr&) = delete;
  ComPtr(ComPtr&& other) noexcept : ptr(other.ptr) { other.ptr = nullptr; }
  ComPtr& operator=(ComPtr&& other) noexcept {
    if (this != &other) {
      reset();
      ptr = other.ptr;
      other.ptr = nullptr;
    }
    return *this;
  }
  ~ComPtr() { reset(); }
  void reset(T* next = nullptr) {
    if (ptr) ptr->Release();
    ptr = next;
  }
  T** put() {
    reset();
    return &ptr;
  }
  void** put_void() {
    reset();
    return reinterpret_cast<void**>(&ptr);
  }
  T* operator->() const { return ptr; }
  explicit operator bool() const { return ptr != nullptr; }
};

struct ScopedBstr {
  BSTR val = nullptr;
  ScopedBstr() = default;
  ScopedBstr(const ScopedBstr&) = delete;
  ScopedBstr& operator=(const ScopedBstr&) = delete;
  ~ScopedBstr() { reset(); }
  void reset() {
    if (val) SysFreeString(val);
    val = nullptr;
  }
  BSTR* put() {
    reset();
    return &val;
  }
};

std::string BstrToUtf8(BSTR b) {
  if (!b) return "";
  const UINT len = SysStringLen(b);
  if (len == 0) return "";
  return WideToUtf8(std::wstring(b, len));
}

std::string HResultToHex(HRESULT hr) {
  std::ostringstream oss;
  oss << "0x" << std::hex << std::uppercase << std::setw(8) << std::setfill('0')
      << static_cast<uint32_t>(hr);
  return oss.str();
}

struct CheckboxRequest {
  bool scopedMode = false;
  std::string operationId;
  std::string targetKey;
  DWORD pid = 0;
  DWORD expectedForegroundPid = 0;
  std::string windowTitle;
  std::string windowIdentifier;
  uint64_t windowNativeHandle = 0;
  std::string elementIdentifier;
  std::string elementTitle;
  bool hasExpectedChecked = false;
  bool expectedChecked = false;
  bool hasTargetChecked = false;
  bool targetChecked = false;
  int32_t timeoutMs = 1500;
  bool hasBaselineSignalSeq = false;
  uint64_t baselineSignalSeq = 0;
  uint64_t baselineMonitorGen = 0;
};

bool ParseStrictUInt64(const std::string& s, uint64_t* out) {
  if (s.empty() || s[0] == '-') return false;
  char* end = nullptr;
  unsigned long long v = std::strtoull(s.c_str(), &end, 10);
  if (end == s.c_str() || *end != '\0') return false;
  *out = static_cast<uint64_t>(v);
  return true;
}

bool ParseCheckboxRequestKv(const std::string& raw, CheckboxRequest* req) {
  size_t pos = 0;
  bool sawAny = false;
  while (pos <= raw.size()) {
    size_t nl = raw.find('\n', pos);
    std::string line = (nl == std::string::npos) ? raw.substr(pos) : raw.substr(pos, nl - pos);
    if (!line.empty() && line.back() == '\r') line.pop_back();
    if (!line.empty()) {
      sawAny = true;
      size_t eq = line.find('=');
      if (eq == std::string::npos || eq == 0) return false;
      const std::string key = line.substr(0, eq);
      const std::string val = line.substr(eq + 1);
      if (key == "scoped_mode") {
        if (val != "0" && val != "1") return false;
        req->scopedMode = (val == "1");
      } else if (key == "operation_id") {
        req->operationId = val;
      } else if (key == "target_key") {
        req->targetKey = val;
      } else if (key == "pid") {
        uint64_t v = 0;
        if (!ParseStrictUInt64(val, &v) || v == 0 || v > std::numeric_limits<DWORD>::max()) return false;
        req->pid = static_cast<DWORD>(v);
      } else if (key == "expected_foreground_pid") {
        uint64_t v = 0;
        if (!ParseStrictUInt64(val, &v) || v == 0 || v > std::numeric_limits<DWORD>::max()) return false;
        req->expectedForegroundPid = static_cast<DWORD>(v);
      } else if (key == "window_native_handle") {
        uint64_t v = 0;
        if (!ParseStrictUInt64(val, &v)) return false;
        req->windowNativeHandle = v;
      } else if (key == "expected_checked") {
        if (val != "0" && val != "1") return false;
        req->hasExpectedChecked = true;
        req->expectedChecked = (val == "1");
      } else if (key == "target_checked") {
        if (val != "0" && val != "1") return false;
        req->hasTargetChecked = true;
        req->targetChecked = (val == "1");
      } else if (key == "timeout_ms") {
        uint64_t v = 0;
        if (!ParseStrictUInt64(val, &v) || v == 0 || v > 60000ULL) return false;
        req->timeoutMs = std::clamp(static_cast<int32_t>(v), 200, 3000);
      } else if (key == "baseline_signal_seq") {
        uint64_t v = 0;
        if (!ParseStrictUInt64(val, &v)) return false;
        req->hasBaselineSignalSeq = true;
        req->baselineSignalSeq = v;
      } else if (key == "baseline_monitor_gen") {
        uint64_t v = 0;
        if (!ParseStrictUInt64(val, &v) || v == 0) return false;
        req->baselineMonitorGen = v;
      } else if (key == "window_title_b64") {
        if (!val.empty() && !DecodeBase64(val, &req->windowTitle)) return false;
      } else if (key == "window_identifier_b64") {
        if (!val.empty() && !DecodeBase64(val, &req->windowIdentifier)) return false;
      } else if (key == "element_identifier_b64") {
        if (!val.empty() && !DecodeBase64(val, &req->elementIdentifier)) return false;
      } else if (key == "element_title_b64") {
        if (!val.empty() && !DecodeBase64(val, &req->elementTitle)) return false;
      }
    }
    if (nl == std::string::npos) break;
    pos = nl + 1;
  }
  return sawAny;
}

struct CheckboxMatchedMeta {
  bool valid = false;
  DWORD pid = 0;
  std::string windowTitle;
  std::string windowIdentifier;
  uint64_t windowNativeHandle = 0;
  std::string elementTitle;
  std::string elementIdentifier;
};

std::string MakeCheckboxJson(
    bool ok,
    const std::string& errorCode,
    const std::string& error,
    bool dispatched,
    bool hasChanged,
    bool changed,
    bool alreadyInTargetState,
    bool hasActualChecked,
    bool actualChecked,
    bool expectedChecked,
    bool targetChecked,
    bool sideEffectPossible,
    bool retrySafe,
    const std::string& outcomeState,
    const std::string& dispatchErrorCode,
    const CheckboxMatchedMeta& meta,
    const PointerObservationData* pointerObs = nullptr) {
  std::ostringstream oss;
  oss << "{\"ok\":" << (ok ? "true" : "false");
  if (!ok) {
    oss << ",\"errorCode\":\"" << JsonEscape(errorCode) << "\""
        << ",\"error\":\"" << JsonEscape(error) << "\"";
  }
  oss << ",\"dispatched\":" << (dispatched ? "true" : "false")
      << ",\"changed\":" << (hasChanged ? (changed ? "true" : "false") : "null")
      << ",\"alreadyInTargetState\":" << (alreadyInTargetState ? "true" : "false")
      << ",\"actualChecked\":" << (hasActualChecked ? (actualChecked ? "true" : "false") : "null")
      << ",\"expectedChecked\":" << (expectedChecked ? "true" : "false")
      << ",\"targetChecked\":" << (targetChecked ? "true" : "false")
      << ",\"sideEffectPossible\":" << (sideEffectPossible ? "true" : "false")
      << ",\"retrySafe\":" << (retrySafe ? "true" : "false")
      << ",\"outcomeState\":\"" << JsonEscape(outcomeState) << "\""
      << ",\"controlEpoch\":" << gControlEpoch.load(std::memory_order_acquire);
  if (!dispatchErrorCode.empty()) {
    oss << ",\"dispatchErrorCode\":\"" << JsonEscape(dispatchErrorCode) << "\"";
  }
  if (meta.valid) {
    oss << ",\"matchedTarget\":{\"pid\":" << meta.pid
        << ",\"windowTitle\":\"" << JsonEscape(meta.windowTitle) << "\""
        << ",\"windowIdentifier\":\"" << JsonEscape(meta.windowIdentifier) << "\""
        << ",\"windowNativeHandle\":" << meta.windowNativeHandle
        << ",\"elementTitle\":\"" << JsonEscape(meta.elementTitle) << "\""
        << ",\"elementIdentifier\":\"" << JsonEscape(meta.elementIdentifier) << "\""
        << ",\"role\":\"UIA_CheckBoxControlTypeId\"}";
  }
  const PointerObservationData fallbackObs = MakeInvalidPointerObservation({MapCheckboxErrorCodeToPointerReason(errorCode)});
  oss << ",\"pointerObservation\":" << SerializePointerObservationJson(pointerObs ? *pointerObs : fallbackObs);
  oss << "}";
  return oss.str();
}

std::string MakeCheckboxPreErrorJson(
    const std::string& code,
    const std::string& msg,
    bool expectedChecked,
    bool targetChecked,
    const CheckboxMatchedMeta& meta = CheckboxMatchedMeta{},
    bool hasActual = false,
    bool actualChecked = false) {
  return MakeCheckboxJson(
      false,
      code,
      msg,
      false,
      true,
      false,
      false,
      hasActual,
      actualChecked,
      expectedChecked,
      targetChecked,
      false,
      true,
      "rejected_before_dispatch",
      "",
      meta);
}

bool ReadUiaToggleBoolean(IUIAutomationTogglePattern* toggle, bool* outChecked, bool* outUnsupported) {
  if (outUnsupported) *outUnsupported = false;
  if (!toggle || !outChecked) return false;
  ToggleState st = ToggleState_Indeterminate;
  const HRESULT hr = toggle->get_CurrentToggleState(&st);
  if (FAILED(hr)) return false;
  if (st == ToggleState_Off) {
    *outChecked = false;
    return true;
  }
  if (st == ToggleState_On) {
    *outChecked = true;
    return true;
  }
  if (outUnsupported) *outUnsupported = true;
  return false;
}

enum class UiaDispatchPhase : int {
  PreDispatch = 0,
  AbortedBeforeDispatch = 1,
  Dispatched = 2,
};

struct UiaCheckboxSharedState {
  std::mutex mu;
  std::condition_variable cv;
  bool done = false;
  std::atomic<int> phase{static_cast<int>(UiaDispatchPhase::PreDispatch)};
  std::atomic<bool> timedOut{false};
  std::atomic<bool> cancelRequested{false};
  std::string resultJson;
};

std::mutex gUiaPhaseMutex;
std::shared_ptr<UiaCheckboxSharedState> gActiveUiaState;

struct ScopedUiaRegistry {
  std::mutex mu;
  std::condition_variable doneCv;
  std::atomic<uint64_t> globalEmergencySeq{0};
  std::unordered_map<std::string, std::shared_ptr<UiaCheckboxSharedState>> states;
  std::unordered_set<std::string> activeTargetKeys;
  std::unordered_set<uint64_t> activeRealHwnds;
  std::unordered_set<std::string> cancelledOpIds;
  std::deque<std::string> cancelledOpOrder;
  int activeWorkers = 0;
};
constexpr int kMaxConcurrentScopedUiaWorkers = 8;
constexpr size_t kMaxCancelledScopedUiaOpIds = 256;

// Heap-allocated immortal registry prevents UAF if a hung COM/UIA scoped worker outlives daemon exit.
ScopedUiaRegistry* GetScopedUiaRegistry() {
  static ScopedUiaRegistry* reg = new ScopedUiaRegistry();
  return reg;
}

void RememberCancelledScopedUiaOpLocked(ScopedUiaRegistry* reg, const std::string& opId) {
  if (!reg || opId.empty()) return;
  if (reg->cancelledOpIds.insert(opId).second) {
    reg->cancelledOpOrder.push_back(opId);
    while (reg->cancelledOpOrder.size() > kMaxCancelledScopedUiaOpIds) {
      reg->cancelledOpIds.erase(reg->cancelledOpOrder.front());
      reg->cancelledOpOrder.pop_front();
    }
  }
}

void SignalAllScopedUiaCancel() {
  ScopedUiaRegistry* reg = GetScopedUiaRegistry();
  std::lock_guard<std::mutex> slk(reg->mu);
  reg->globalEmergencySeq.fetch_add(1, std::memory_order_acq_rel);
  for (auto& kv : reg->states) {
    if (kv.second) {
      kv.second->cancelRequested.store(true, std::memory_order_release);
      kv.second->timedOut.store(true, std::memory_order_release);
      int expected = static_cast<int>(UiaDispatchPhase::PreDispatch);
      kv.second->phase.compare_exchange_strong(
          expected, static_cast<int>(UiaDispatchPhase::AbortedBeforeDispatch), std::memory_order_acq_rel);
    }
  }
}

void SignalUiaCancelLocked() {
  if (gActiveUiaState) {
    gActiveUiaState->cancelRequested.store(true, std::memory_order_release);
    gActiveUiaState->timedOut.store(true, std::memory_order_release);
    int expected = static_cast<int>(UiaDispatchPhase::PreDispatch);
    gActiveUiaState->phase.compare_exchange_strong(
        expected, static_cast<int>(UiaDispatchPhase::AbortedBeforeDispatch), std::memory_order_acq_rel);
  }
}

struct EnumPidWindowsCtx {
  DWORD pid = 0;
  uint64_t expectedHandle = 0;
  bool truncated = false;
  std::vector<HWND> hwnds;
};

BOOL CALLBACK EnumPidWindowsProc(HWND hwnd, LPARAM lParam) {
  auto* ctx = reinterpret_cast<EnumPidWindowsCtx*>(lParam);
  if (!ctx || !hwnd || !IsWindow(hwnd)) return TRUE;
  if (ctx->expectedHandle == 0 && !IsWindowVisible(hwnd)) return TRUE;
  DWORD wpid = 0;
  GetWindowThreadProcessId(hwnd, &wpid);
  if (wpid != ctx->pid) return TRUE;
  if (ctx->expectedHandle != 0 && reinterpret_cast<uintptr_t>(hwnd) != static_cast<uintptr_t>(ctx->expectedHandle)) {
    return TRUE;
  }
  if (ctx->hwnds.size() >= 128) {
    ctx->truncated = true;
    return FALSE;
  }
  ctx->hwnds.push_back(hwnd);
  return TRUE;
}

std::string RunUiaCheckboxWorker(
    const CheckboxRequest& req,
    uint64_t expectedCancelSeq,
    bool checkCancelSeq,
    uint64_t enqueueEpoch,
    int64_t deadlineMs,
    const std::shared_ptr<UiaCheckboxSharedState>& state,
    uint64_t expectedEmergencySeq = 0) {
  auto checkPreAbort = [&](std::string* outJson) -> bool {
    if (gFaultListenerLost.load(std::memory_order_acquire) ||
        (gDaemonMode.load(std::memory_order_acquire) && !IsDaemonListenerHealthy())) {
      *outJson = MakeCheckboxPreErrorJson(
          "input_listener_unavailable",
          "Windows physical input monitor faulted before checkbox dispatch.",
          req.expectedChecked,
          req.targetChecked);
      return true;
    }
    if (state->cancelRequested.load(std::memory_order_acquire) ||
        state->phase.load(std::memory_order_acquire) == static_cast<int>(UiaDispatchPhase::AbortedBeforeDispatch)) {
      *outJson = MakeCheckboxPreErrorJson(
          "cancelled",
          "Direct checkbox operation was cancelled before dispatch.",
          req.expectedChecked,
          req.targetChecked);
      return true;
    }
    if (req.scopedMode) {
      if (GetScopedUiaRegistry()->globalEmergencySeq.load(std::memory_order_acquire) != expectedEmergencySeq) {
        *outJson = MakeCheckboxPreErrorJson(
            "cancelled",
            "Scoped Direct-UI operation was cancelled by global stop before dispatch.",
            req.expectedChecked,
            req.targetChecked);
        return true;
      }
    } else {
      if (checkCancelSeq && gCancelSeq.load(std::memory_order_acquire) != expectedCancelSeq) {
        *outJson = MakeCheckboxPreErrorJson(
            "cancelled",
            "Direct checkbox operation was cancelled before dispatch.",
            req.expectedChecked,
            req.targetChecked);
        return true;
      }
      if (gControlEpoch.load(std::memory_order_acquire) != enqueueEpoch) {
        if (gPreemptedUntilMs.load(std::memory_order_acquire) > NowMs()) {
          *outJson = MakeCheckboxPreErrorJson(
              "interrupted_by_user",
              "Physical user input detected before checkbox dispatch; aborted cleanly.",
              req.expectedChecked,
              req.targetChecked);
        } else {
          *outJson = MakeCheckboxPreErrorJson(
              "cancelled",
              "Control epoch changed before checkbox dispatch; aborted cleanly.",
              req.expectedChecked,
              req.targetChecked);
        }
        return true;
      }
    }
    if (state->timedOut.load(std::memory_order_acquire) || NowMs() >= deadlineMs) {
      *outJson = MakeCheckboxPreErrorJson(
          "operation_timeout",
          "Timed out locating/verifying Windows UIA checkbox before dispatch.",
          req.expectedChecked,
          req.targetChecked);
      return true;
    }
    if (!IsInputDesktopAccessible()) {
      *outJson = MakeCheckboxPreErrorJson(
          "input_desktop_unavailable",
          "Windows input desktop became locked before checkbox dispatch.",
          req.expectedChecked,
          req.targetChecked);
      return true;
    }
    return false;
  };

  if (!IsCurrentProcessElevated() && IsPidElevated(req.pid)) {
    return MakeCheckboxPreErrorJson(
        "uipi_elevated_target",
        "Target process is elevated (High Integrity); Windows UIPI blocks UIA control from a non-elevated process.",
        req.expectedChecked,
        req.targetChecked);
  }

  const HRESULT hrCo = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  const bool needCoUninit = SUCCEEDED(hrCo);
  struct CoGuard {
    bool active = false;
    ~CoGuard() { if (active) CoUninitialize(); }
  } coGuard{needCoUninit};
  if (FAILED(hrCo) && hrCo != RPC_E_CHANGED_MODE) {
    return MakeCheckboxPreErrorJson(
        "uia_init_failed",
        "CoInitializeEx(COINIT_MULTITHREADED) failed (" + HResultToHex(hrCo) + ").",
        req.expectedChecked,
        req.targetChecked);
  }

  // Instantiate CUIAutomation8 first so IUIAutomation2::put_TransactionTimeout / put_ConnectionTimeout actually apply (P0-2)
  ComPtr<IUIAutomation> uia;
  HRESULT hrCreate = E_FAIL;
#ifdef __CUIAutomation8_FWD_DEFINED__
  hrCreate = CoCreateInstance(
      __uuidof(CUIAutomation8), nullptr, CLSCTX_INPROC_SERVER, __uuidof(IUIAutomation), uia.put_void());
#endif
  if (FAILED(hrCreate) || !uia) {
    hrCreate = CoCreateInstance(
        __uuidof(CUIAutomation), nullptr, CLSCTX_INPROC_SERVER, __uuidof(IUIAutomation), uia.put_void());
  }
  if (FAILED(hrCreate) || !uia) {
    return MakeCheckboxPreErrorJson(
        "uia_init_failed",
        "CoCreateInstance(CUIAutomation8/CUIAutomation) failed (" + HResultToHex(hrCreate) + ").",
        req.expectedChecked,
        req.targetChecked);
  }

#ifdef __IUIAutomation2_INTERFACE_DEFINED__
  {
    ComPtr<IUIAutomation2> uia2;
    if (SUCCEEDED(uia->QueryInterface(__uuidof(IUIAutomation2), uia2.put_void())) && uia2) {
      const DWORD txMs = static_cast<DWORD>(std::clamp(req.timeoutMs, 200, 3000));
      uia2->put_ConnectionTimeout(txMs);
      uia2->put_TransactionTimeout(txMs);
    }
  }
#endif

  // 1. Enumerate candidate top-level windows belonging strictly to req.pid
  EnumPidWindowsCtx enumCtx{};
  enumCtx.pid = req.pid;
  enumCtx.expectedHandle = req.windowNativeHandle;
  EnumWindows(EnumPidWindowsProc, reinterpret_cast<LPARAM>(&enumCtx));

  ComPtr<IUIAutomationElement> matchedWindow;
  CheckboxMatchedMeta meta{};
  meta.pid = req.pid;
  int matchedWinCount = 0;

  for (HWND hwnd : enumCtx.hwnds) {
    std::string abortJson;
    if (checkPreAbort(&abortJson)) return abortJson;

    if (IsTargetWindowUipiBlocked(hwnd)) {
      return MakeCheckboxPreErrorJson(
          "uipi_elevated_target",
          "Target window is elevated (High Integrity); Windows UIPI blocks UIA control.",
          req.expectedChecked,
          req.targetChecked);
    }

    ComPtr<IUIAutomationElement> winEl;
    if (FAILED(uia->ElementFromHandle(hwnd, winEl.put())) || !winEl) continue;

    int elPid = 0;
    if (FAILED(winEl->get_CurrentProcessId(&elPid)) || static_cast<DWORD>(elPid) != req.pid) continue;

    CONTROLTYPEID ctrlType = 0;
    if (FAILED(winEl->get_CurrentControlType(&ctrlType)) || ctrlType != UIA_WindowControlTypeId) continue;

    ScopedBstr bName;
    ScopedBstr bAutoId;
    winEl->get_CurrentName(bName.put());
    winEl->get_CurrentAutomationId(bAutoId.put());
    std::string wTitle = BstrToUtf8(bName.val);
    std::string wAutoId = BstrToUtf8(bAutoId.val);

    if (!req.windowTitle.empty() && wTitle != req.windowTitle) continue;
    if (!req.windowIdentifier.empty() && wAutoId != req.windowIdentifier) continue;

    matchedWinCount += 1;
    if (matchedWinCount == 1) {
      matchedWindow = std::move(winEl);
      meta.windowTitle = std::move(wTitle);
      meta.windowIdentifier = std::move(wAutoId);
      meta.windowNativeHandle = static_cast<uint64_t>(reinterpret_cast<uintptr_t>(hwnd));
    } else {
      return MakeCheckboxPreErrorJson(
          "window_ambiguous",
          "Multiple UIA Window elements matched the pinned window identity; refusing ambiguous target.",
          req.expectedChecked,
          req.targetChecked);
    }
  }

  if (enumCtx.truncated) {
    return MakeCheckboxPreErrorJson(
        matchedWindow ? "window_ambiguous" : "target_search_truncated",
        matchedWindow
            ? "Top-level window enumeration was truncated at safety limit (128); cannot prove target window uniqueness."
            : "Top-level window enumeration was truncated at safety limit (128) before locating target window.",
        req.expectedChecked,
        req.targetChecked);
  }

  if (!matchedWindow) {
    return MakeCheckboxPreErrorJson(
        "window_not_found",
        "No UIA Window in target PID matched the pinned window identity.",
        req.expectedChecked,
        req.targetChecked);
  }

  // Secondary native mutual exclusion on the RESOLVED real HWND (prevents alias bypass & covers timeout draining!)
  struct ScopedRealHwndGuard {
    bool active = false;
    uint64_t hwndVal = 0;
    ~ScopedRealHwndGuard() {
      if (active && hwndVal != 0) {
        ScopedUiaRegistry* reg = GetScopedUiaRegistry();
        std::lock_guard<std::mutex> slk(reg->mu);
        reg->activeRealHwnds.erase(hwndVal);
      }
    }
  } realHwndGuard;
  if (req.scopedMode) {
    if (meta.windowNativeHandle == 0) {
      return MakeCheckboxPreErrorJson(
          "window_not_found",
          "Resolved UIA window lacked a valid HWND for real-window mutual exclusion.",
          req.expectedChecked,
          req.targetChecked,
          meta);
    }
    ScopedUiaRegistry* reg = GetScopedUiaRegistry();
    std::lock_guard<std::mutex> slk(reg->mu);
    if (!reg->activeRealHwnds.insert(meta.windowNativeHandle).second) {
      return MakeCheckboxPreErrorJson(
          "target_window_conflict",
          "Resolved Windows HWND is already held by another active or draining scoped Direct-UI operation (alias rejected).",
          req.expectedChecked,
          req.targetChecked,
          meta);
    }
    realHwndGuard.active = true;
    realHwndGuard.hwndVal = meta.windowNativeHandle;
  }

  // 2. Bounded BFS within pinned window using public ControlViewWalker
  ComPtr<IUIAutomationTreeWalker> walker;
  if (FAILED(uia->get_ControlViewWalker(walker.put())) || !walker) {
    return MakeCheckboxPreErrorJson(
        "uia_init_failed",
        "Failed to obtain UIA ControlViewWalker.",
        req.expectedChecked,
        req.targetChecked);
  }

  constexpr size_t kMaxUiaNodes = 1500;
  constexpr int kMaxUiaDepth = 16;
  struct WalkNode {
    ComPtr<IUIAutomationElement> el;
    int depth = 0;
  };
  std::deque<WalkNode> queue;
  matchedWindow->AddRef();
  queue.push_back(WalkNode{ComPtr<IUIAutomationElement>(matchedWindow.ptr), 0});

  ComPtr<IUIAutomationElement> matchedCheckbox;
  int matchedCheckboxCount = 0;
  int matchedNonCheckboxCount = 0;
  size_t visited = 0;
  bool treeSearchTruncated = false;

  while (!queue.empty() && visited < kMaxUiaNodes) {
    std::string abortJson;
    if (checkPreAbort(&abortJson)) return abortJson;

    WalkNode cur = std::move(queue.front());
    queue.pop_front();
    visited += 1;

    int nodePid = 0;
    if (FAILED(cur.el->get_CurrentProcessId(&nodePid)) || static_cast<DWORD>(nodePid) != req.pid) {
      continue;
    }

    std::string eAutoId;
    std::string eName;
    if (!req.elementIdentifier.empty()) {
      ScopedBstr b;
      if (SUCCEEDED(cur.el->get_CurrentAutomationId(b.put()))) eAutoId = BstrToUtf8(b.val);
    }
    if (!req.elementTitle.empty()) {
      ScopedBstr b;
      if (SUCCEEDED(cur.el->get_CurrentName(b.put()))) eName = BstrToUtf8(b.val);
    }

    const bool idMatch = req.elementIdentifier.empty() || (eAutoId == req.elementIdentifier);
    const bool titleMatch = req.elementTitle.empty() || (eName == req.elementTitle);
    if (idMatch && titleMatch) {
      CONTROLTYPEID ctype = 0;
      if (SUCCEEDED(cur.el->get_CurrentControlType(&ctype))) {
        if (ctype == UIA_CheckBoxControlTypeId) {
          matchedCheckboxCount += 1;
          if (matchedCheckboxCount == 1) {
            cur.el->AddRef();
            matchedCheckbox.reset(cur.el.ptr);
            if (req.elementIdentifier.empty()) {
              ScopedBstr b;
              if (SUCCEEDED(cur.el->get_CurrentAutomationId(b.put()))) eAutoId = BstrToUtf8(b.val);
            }
            if (req.elementTitle.empty()) {
              ScopedBstr b;
              if (SUCCEEDED(cur.el->get_CurrentName(b.put()))) eName = BstrToUtf8(b.val);
            }
            meta.elementIdentifier = std::move(eAutoId);
            meta.elementTitle = std::move(eName);
            meta.valid = true;
          } else {
            return MakeCheckboxPreErrorJson(
                "target_ambiguous",
                "Multiple UIA CheckBox elements matched the pinned element identity; refusing ambiguous target.",
                req.expectedChecked,
                req.targetChecked);
          }
        } else if (ctype != UIA_WindowControlTypeId) {
          matchedNonCheckboxCount += 1;
        }
      }
    }

    ComPtr<IUIAutomationElement> child;
    if (SUCCEEDED(walker->GetFirstChildElement(cur.el.ptr, child.put())) && child) {
      if (cur.depth >= kMaxUiaDepth) {
        treeSearchTruncated = true;
      } else {
        while (child) {
          if ((visited + queue.size()) >= kMaxUiaNodes) {
            treeSearchTruncated = true;
            break;
          }
          ComPtr<IUIAutomationElement> nextSibling;
          walker->GetNextSiblingElement(child.ptr, nextSibling.put());
          queue.push_back(WalkNode{std::move(child), cur.depth + 1});
          child = std::move(nextSibling);
        }
      }
    }
  }
  if (!queue.empty()) {
    treeSearchTruncated = true;
  }

  if (treeSearchTruncated) {
    return MakeCheckboxPreErrorJson(
        matchedCheckbox ? "target_ambiguous" : "target_search_truncated",
        matchedCheckbox
            ? "UIA tree traversal was truncated at node/depth safety limit; cannot prove matched checkbox is unique."
            : "UIA tree traversal was truncated at node/depth safety limit before target checkbox was found.",
        req.expectedChecked,
        req.targetChecked);
  }

  if (!matchedCheckbox) {
    if (matchedNonCheckboxCount > 0) {
      return MakeCheckboxPreErrorJson(
          "unsupported_control",
          "Matched element is not a standard Windows UIA CheckBox control.",
          req.expectedChecked,
          req.targetChecked);
    }
    return MakeCheckboxPreErrorJson(
        "target_not_found",
        "No UIA CheckBox in the pinned window matched the element identity.",
        req.expectedChecked,
        req.targetChecked);
  }

  // 3. Strict standard checkbox validation: enabled, TogglePattern, non-indeterminate boolean state
  BOOL isEnabled = FALSE;
  if (FAILED(matchedCheckbox->get_CurrentIsEnabled(&isEnabled)) || !isEnabled) {
    return MakeCheckboxPreErrorJson(
        "control_disabled",
        "Target UIA CheckBox is disabled or enabled state could not be confirmed.",
        req.expectedChecked,
        req.targetChecked,
        meta);
  }

  ComPtr<IUIAutomationTogglePattern> togglePattern;
  const HRESULT hrPat = matchedCheckbox->GetCurrentPatternAs(
      UIA_TogglePatternId, __uuidof(IUIAutomationTogglePattern), togglePattern.put_void());
  if (FAILED(hrPat) || !togglePattern) {
    return MakeCheckboxPreErrorJson(
        "unsupported_control",
        "Target UIA CheckBox does not expose public IUIAutomationTogglePattern.",
        req.expectedChecked,
        req.targetChecked,
        meta);
  }

  bool currentChecked = false;
  bool unsupportedState = false;
  if (!ReadUiaToggleBoolean(togglePattern.ptr, &currentChecked, &unsupportedState)) {
    return MakeCheckboxPreErrorJson(
        "unsupported_checkbox_state",
        unsupportedState
            ? "Target UIA CheckBox is in Indeterminate state; refusing operation."
            : "Unable to read current ToggleState of target UIA CheckBox.",
        req.expectedChecked,
        req.targetChecked,
        meta);
  }

  if (currentChecked != req.expectedChecked) {
    return MakeCheckboxPreErrorJson(
        "checkbox_state_mismatch",
        "Current checkbox state does not match expected_checked; re-observe before retrying.",
        req.expectedChecked,
        req.targetChecked,
        meta,
        true,
        currentChecked);
  }

  if (currentChecked == req.targetChecked) {
    return MakeCheckboxJson(
        true,
        "",
        "",
        false,
        true,
        false,
        true,
        true,
        currentChecked,
        req.expectedChecked,
        req.targetChecked,
        false,
        true,
        "already_in_target_state",
        "",
        meta);
  }

  // 4. Final pre-dispatch check + unconsumed takeover signal check + foreground HWND re-verification + atomic CAS arbitration (P0-2/P0-3/P1-2)
  bool canDispatch = false;
  if (!req.scopedMode) {
    std::string abortJson;
    if (checkPreAbort(&abortJson)) return abortJson;
    const ForegroundWindowInfo fgNow = QueryForegroundWindow();
    if (!fgNow.valid || fgNow.pid == 0) {
      return MakeCheckboxPreErrorJson(
          "foreground_window_unavailable",
          "Unable to re-verify foreground window PID immediately before Windows UIA Toggle() dispatch.",
          req.expectedChecked,
          req.targetChecked,
          meta);
    }
    if (fgNow.pid != req.expectedForegroundPid) {
      return MakeCheckboxPreErrorJson(
          "foreground_window_changed",
          "Foreground window PID changed before Windows UIA Toggle() dispatch; aborted cleanly.",
          req.expectedChecked,
          req.targetChecked,
          meta);
    }
    std::lock_guard<std::mutex> plk(gUiaPhaseMutex);
    if ((!checkCancelSeq || gCancelSeq.load(std::memory_order_acquire) == expectedCancelSeq) &&
        gControlEpoch.load(std::memory_order_acquire) == enqueueEpoch &&
        !gFaultListenerLost.load(std::memory_order_acquire) &&
        !state->timedOut.load(std::memory_order_acquire) &&
        !state->cancelRequested.load(std::memory_order_acquire) &&
        NowMs() < deadlineMs) {
      int expectedPhase = static_cast<int>(UiaDispatchPhase::PreDispatch);
      canDispatch = state->phase.compare_exchange_strong(
          expectedPhase, static_cast<int>(UiaDispatchPhase::Dispatched), std::memory_order_acq_rel);
    }
  } else {
    const uint64_t targetHwnd = meta.windowNativeHandle != 0 ? meta.windowNativeHandle : req.windowNativeHandle;
    uint64_t nextBaselineSeq = req.baselineSignalSeq;
    for (int attempt = 0; attempt < 3; ++attempt) {
      std::string abortJson;
      if (checkPreAbort(&abortJson)) return abortJson;
      const ScopedWinSignalCheckOutcome sigCheck = CheckUnconsumedTakeoverSignalsForScopedOpWin(
          req.pid, targetHwnd, nextBaselineSeq, req.baselineMonitorGen);
      if (!sigCheck.ok) {
        return MakeCheckboxPreErrorJson(
            sigCheck.errorCode,
            sigCheck.error,
            req.expectedChecked,
            req.targetChecked,
            meta);
      }
      const ForegroundWindowInfo fgNow = QueryForegroundWindow();
      if (!fgNow.valid || fgNow.pid == 0) {
        return MakeCheckboxPreErrorJson(
            "foreground_window_unavailable",
            "Unable to re-verify foreground window PID immediately before Windows UIA Toggle() dispatch.",
            req.expectedChecked,
            req.targetChecked,
            meta);
      }
      if (fgNow.pid == req.pid) {
        const bool provablyDistinctHwnd = (targetHwnd != 0 && fgNow.windowId != 0 && fgNow.windowId != targetHwnd);
        if (!provablyDistinctHwnd) {
          return MakeCheckboxPreErrorJson(
              "human_window_priority",
              "Target window HWND is focused by the user (or same-PID HWND could not be disambiguated); human priority enforced.",
              req.expectedChecked,
              req.targetChecked,
              meta);
        }
      }
      bool retryForNewSignal = false;
      {
        ScopedUiaRegistry* reg = GetScopedUiaRegistry();
        std::lock_guard<std::mutex> slk(reg->mu);
        if (reg->globalEmergencySeq.load(std::memory_order_acquire) == expectedEmergencySeq &&
            !gFaultListenerLost.load(std::memory_order_acquire) &&
            !state->timedOut.load(std::memory_order_acquire) &&
            !state->cancelRequested.load(std::memory_order_acquire) &&
            NowMs() < deadlineMs &&
            gActiveWatchGen.load(std::memory_order_acquire) == req.baselineMonitorGen) {
          const uint64_t prod = gProducerState.load(std::memory_order_acquire);
          const uint64_t prodSeq = (UnpackGen(prod) == req.baselineMonitorGen) ? UnpackSeq(prod) : 0;
          const bool hasUnresolvedRaw =
              gRawRingTail.load(std::memory_order_acquire) != gRawRingHead.load(std::memory_order_acquire);
          const bool ovChanged =
              (gRawRingOverflowGen.load(std::memory_order_acquire) == req.baselineMonitorGen) &&
              (gRawRingOverflowSeq.load(std::memory_order_acquire) != sigCheck.checkedOverflowSeq);
          if (hasUnresolvedRaw || prodSeq != sigCheck.checkedSeq || ovChanged) {
            retryForNewSignal = true;
          } else {
            int expectedPhase = static_cast<int>(UiaDispatchPhase::PreDispatch);
            canDispatch = state->phase.compare_exchange_strong(
                expectedPhase, static_cast<int>(UiaDispatchPhase::Dispatched), std::memory_order_acq_rel);
          }
        }
      }
      if (canDispatch || !retryForNewSignal) break;
      nextBaselineSeq = sigCheck.checkedSeq;
    }
    if (!canDispatch) {
      std::string abortJson;
      if (checkPreAbort(&abortJson)) return abortJson;
      return MakeCheckboxPreErrorJson(
          "human_window_priority",
          "Continuous physical takeover input raced with Windows pre-dispatch verification; conservatively aborted.",
          req.expectedChecked,
          req.targetChecked,
          meta);
    }
  }
  if (!canDispatch) {
    std::string abortJson;
    if (checkPreAbort(&abortJson)) return abortJson;
    return MakeCheckboxPreErrorJson(
        "cancelled",
        "Direct checkbox operation lost pre-dispatch arbitration to cancel/timeout.",
        req.expectedChecked,
        req.targetChecked,
        meta);
  }

  // 5. Direct native pointer observation pre-window snapshot (coordinates stay strictly stack-local, never logged/output).
  // Anchor obsPreEpoch to enqueueEpoch (verified == gControlEpoch inside the atomic CAS lock above).
  // Limitation: WH_MOUSE_LL callbacks are delivered asynchronously on the hook thread; we intentionally do NOT add
  // synchronous waits, dummy event fences, or sleeps before obsPost sampling, so trailing events arriving after
  // obsPost are outside this window and zero observed events alone never relaxes full acceptance checks.
  const bool obsPreDesktopOk = IsInputDesktopAccessible();
  const bool obsPreFault = gFaultListenerLost.load(std::memory_order_acquire);
  const bool obsPreHealthy = IsDaemonListenerHealthyForObservation();
  const uint64_t obsPreMonSeq = gMonitorLifecycleSeq.load(std::memory_order_acquire);
  const uint64_t obsPreExt = gExternalMouseEventCount.load(std::memory_order_acquire);
  const uint64_t obsPreOwn = gMouseOwnEchoCount.load(std::memory_order_acquire);
  const uint64_t obsPreEpoch = enqueueEpoch;
  const uint64_t effectiveObsPreEpoch = req.scopedMode ? gControlEpoch.load(std::memory_order_acquire) : obsPreEpoch;
  double obsPreX = 0.0;
  double obsPreY = 0.0;
  const bool obsPreCursorOk = TrySampleCursorPosDirect(&obsPreX, &obsPreY);

  // Single IUIAutomationTogglePattern::Toggle() dispatch (NEVER retried, NEVER SendInput fallback)
  const HRESULT hrToggle = togglePattern->Toggle();

  // 6. Bounded post-dispatch readback (even if hrToggle failed, because the target app may have toggled!)
  const int64_t readbackEndMs = std::min<int64_t>(deadlineMs, NowMs() + 250);
  bool readOk = false;
  bool readChecked = false;
  bool readUnsupported = false;
  while (true) {
    if (state->cancelRequested.load(std::memory_order_acquire) ||
        state->timedOut.load(std::memory_order_acquire) ||
        (req.scopedMode && GetScopedUiaRegistry()->globalEmergencySeq.load(std::memory_order_acquire) != expectedEmergencySeq)) {
      break;
    }
    readUnsupported = false;
    if (ReadUiaToggleBoolean(togglePattern.ptr, &readChecked, &readUnsupported)) {
      readOk = true;
      if (readChecked == req.targetChecked) break;
    } else if (readUnsupported) {
      readOk = false;
      break;
    }
    if (NowMs() >= readbackEndMs || state->timedOut.load(std::memory_order_acquire) || state->cancelRequested.load(std::memory_order_acquire)) break;
    Sleep(25);
  }

  // Direct native pointer observation post-window snapshot (immediately after dispatch + readback; no sync fence/sleep)
  const bool obsPostDesktopOk = IsInputDesktopAccessible();
  const bool obsPostFault = gFaultListenerLost.load(std::memory_order_acquire);
  const bool obsPostHealthy = IsDaemonListenerHealthyForObservation();
  const uint64_t obsPostMonSeq = gMonitorLifecycleSeq.load(std::memory_order_acquire);
  const uint64_t obsPostExt = gExternalMouseEventCount.load(std::memory_order_acquire);
  const uint64_t obsPostOwn = gMouseOwnEchoCount.load(std::memory_order_acquire);
  const uint64_t obsPostEpoch = gControlEpoch.load(std::memory_order_acquire);
  double obsPostX = 0.0;
  double obsPostY = 0.0;
  const bool obsPostCursorOk = TrySampleCursorPosDirect(&obsPostX, &obsPostY);
  const bool obsTimedOut = state->timedOut.load(std::memory_order_acquire) || (!readOk && NowMs() >= deadlineMs);
  // Observation-only cancellation check: strictly scoped to this run's expectedCancelSeq.
  // Every explicit cancel source (cancel, emergency-release, shutdown, stdin-EOF teardown) increments gCancelSeq.
  // Do NOT read global gCancelRequested here (historical user preemption after cooldown leaves it true,
  // and we must never clear global gCancelRequested or alter dispatch/emergency-release/preemption rules).
  // Listener faults are handled via obsPreFault/obsPostFault/obsPreHealthy/obsPostHealthy, and in-window
  // user movement is reported directly via observedExternalMouseEvents / controlEpochDelta / netCursorDisplacement.
  const bool obsCancelled = (!req.scopedMode && checkCancelSeq && gCancelSeq.load(std::memory_order_acquire) != expectedCancelSeq) || (req.scopedMode && (GetScopedUiaRegistry()->globalEmergencySeq.load(std::memory_order_acquire) != expectedEmergencySeq || state->cancelRequested.load(std::memory_order_acquire)));

  PointerObservationData pointerObs;
  {
    std::vector<std::string> reasons;
    if (!obsPreDesktopOk || !obsPostDesktopOk) PushUniqueReason(&reasons, "permission_missing");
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
      pointerObs.valid = true;
      pointerObs.windowComplete = true;
      pointerObs.externalMouseEvents = obsPostExt - obsPreExt;
      pointerObs.ownMouseEchoEvents = obsPostOwn - obsPreOwn;
      pointerObs.controlEpochDelta = obsPostEpoch - effectiveObsPreEpoch;
      pointerObs.netCursorDisplacement = netDisp;
    } else {
      pointerObs = MakeInvalidPointerObservation(reasons);
    }
  }

  const std::string dispatchErr = FAILED(hrToggle) ? HResultToHex(hrToggle) : "";
  if (readOk) {
    const bool changed = (readChecked != req.expectedChecked);
    if (SUCCEEDED(hrToggle) && readChecked == req.targetChecked) {
      return MakeCheckboxJson(
          true, "", "", true, true, changed, false, true, readChecked,
          req.expectedChecked, req.targetChecked, true, false, "verified", "", meta, &pointerObs);
    }
    if (FAILED(hrToggle) && readChecked == req.targetChecked) {
      return MakeCheckboxJson(
          false,
          "dispatch_error_effect_observed",
          "UIA Toggle() returned " + dispatchErr + ", yet readback observed target state; do not retry blindly.",
          true, true, changed, false, true, readChecked,
          req.expectedChecked, req.targetChecked, true, false,
          "dispatch_error_effect_observed", dispatchErr, meta, &pointerObs);
    }
    if (FAILED(hrToggle)) {
      return MakeCheckboxJson(
          false,
          "dispatch_failed",
          "UIA Toggle() returned " + dispatchErr + " and readback did not reach target state; side effects cannot be ruled out.",
          true, true, changed, false, true, readChecked,
          req.expectedChecked, req.targetChecked, true, false,
          "dispatch_failed_readback_unchanged", dispatchErr, meta, &pointerObs);
    }
    return MakeCheckboxJson(
        false,
        "post_state_mismatch",
        "UIA Toggle() succeeded but post-dispatch readback did not match target_checked; do not retry blindly.",
        true, true, changed, false, true, readChecked,
        req.expectedChecked, req.targetChecked, true, false,
        "post_state_mismatch", "", meta, &pointerObs);
  }

  if (readUnsupported) {
    return MakeCheckboxJson(
        false,
        "post_state_unsupported_indeterminate",
        "UIA Toggle() was dispatched and checkbox transitioned to unsupported Indeterminate state; do not retry blindly.",
        true, false, false, false, false, false,
        req.expectedChecked, req.targetChecked, true, false,
        "post_state_unsupported_indeterminate", dispatchErr, meta, &pointerObs);
  }

  return MakeCheckboxJson(
      false,
      "outcome_unknown",
      SUCCEEDED(hrToggle)
          ? "UIA Toggle() was dispatched but post-dispatch state could not be confirmed; outcome is unknown."
          : "UIA Toggle() returned " + dispatchErr + " and post-dispatch state could not be confirmed; action may have taken effect.",
      true, false, false, false, false, false,
      req.expectedChecked, req.targetChecked, true, false,
      "unknown", dispatchErr, meta, &pointerObs);
}

std::string HandleSetCheckboxCommand(
    const std::string& payloadB64,
    uint64_t expectedCancelSeq,
    bool checkCancelSeq,
    uint64_t enqueueEpoch,
    int64_t enqueueMs) {
  std::string utf8;
  if (!DecodeBase64(payloadB64, &utf8)) {
    return MakeCheckboxPreErrorJson("invalid_arguments", "invalid base64 payload for set-checkbox-b64", false, false);
  }
  CheckboxRequest req{};
  if (!ParseCheckboxRequestKv(utf8, &req) || req.pid == 0 || req.expectedForegroundPid == 0 ||
      !req.hasExpectedChecked || !req.hasTargetChecked) {
    return MakeCheckboxPreErrorJson("invalid_arguments", "invalid fields for set-checkbox-b64", req.expectedChecked, req.targetChecked);
  }
  if (req.windowTitle.empty() && req.windowIdentifier.empty() && req.windowNativeHandle == 0) {
    return MakeCheckboxPreErrorJson(
        "missing_target_identity",
        "Windows UIA setCheckboxState requires window_title, window_identifier, or window_native_handle.",
        req.expectedChecked,
        req.targetChecked);
  }
  if (req.elementIdentifier.empty() && req.elementTitle.empty()) {
    return MakeCheckboxPreErrorJson(
        "missing_target_identity",
        "Windows UIA setCheckboxState requires element_identifier or element_title.",
        req.expectedChecked,
        req.targetChecked);
  }

  if (checkCancelSeq && gCancelSeq.load(std::memory_order_acquire) != expectedCancelSeq) {
    return MakeCheckboxPreErrorJson(
        "cancelled",
        "Direct checkbox operation was cancelled prior to execution.",
        req.expectedChecked,
        req.targetChecked);
  }

  // Fixed absolute deadline anchored to enqueue time (P0-2)
  const int64_t baseMs = enqueueMs > 0 ? enqueueMs : NowMs();
  const int64_t deadlineMs = baseMs + req.timeoutMs;
  if (NowMs() >= deadlineMs) {
    return MakeCheckboxPreErrorJson(
        "operation_timeout",
        "Direct checkbox operation expired in daemon queue before execution.",
        req.expectedChecked,
        req.targetChecked);
  }

  // Strict single-flight: refuse new UIA work while any previous worker is still draining (P0-2)
  if (gActiveUiaWorkers.load(std::memory_order_acquire) >= 1) {
    return MakeCheckboxPreErrorJson(
        "control_busy",
        "Previous Windows UIA call is still active/draining; refusing concurrent UIA operation.",
        req.expectedChecked,
        req.targetChecked);
  }

  // Brief non-blocking check against active mouse/keyboard injection; do NOT hold gInjectMutex across UIA wait!
  {
    std::unique_lock<std::mutex> injectProbe(gInjectMutex, std::try_to_lock);
    if (!injectProbe.owns_lock() || gInjectionActive.load(std::memory_order_acquire)) {
      return MakeCheckboxPreErrorJson(
          "control_busy",
          "Another desktop control input action is currently in progress.",
          req.expectedChecked,
          req.targetChecked);
    }
  }

  const std::string preflightErr = PreflightDaemonCheck(true);
  if (!preflightErr.empty()) {
    // Re-wrap with explicit dispatched:false proof
    std::string code = "input_listener_unavailable";
    if (preflightErr.find("input_desktop_unavailable") != std::string::npos) code = "input_desktop_unavailable";
    else if (preflightErr.find("user_cooldown_active") != std::string::npos) code = "user_cooldown_active";
    else if (preflightErr.find("control_busy") != std::string::npos) code = "control_busy";
    return MakeCheckboxPreErrorJson(code, "Windows daemon preflight blocked checkbox operation before dispatch.", req.expectedChecked, req.targetChecked);
  }

  auto state = std::make_shared<UiaCheckboxSharedState>();
  {
    std::lock_guard<std::mutex> plk(gUiaPhaseMutex);
    if (checkCancelSeq && gCancelSeq.load(std::memory_order_acquire) != expectedCancelSeq) {
      return MakeCheckboxPreErrorJson(
          "cancelled",
          "Direct checkbox operation was cancelled before launching UIA worker.",
          req.expectedChecked,
          req.targetChecked);
    }
    gActiveUiaState = state;
  }
  struct ActiveUiaStateGuard {
    std::shared_ptr<UiaCheckboxSharedState> mine;
    ~ActiveUiaStateGuard() {
      std::lock_guard<std::mutex> plk(gUiaPhaseMutex);
      if (gActiveUiaState == mine) {
        gActiveUiaState.reset();
      }
    }
  } activeStateGuard{state};

  gActiveUiaWorkers.fetch_add(1, std::memory_order_acq_rel);

  std::thread uiaThread([req, expectedCancelSeq, checkCancelSeq, enqueueEpoch, deadlineMs, state]() {
    std::string json;
    try {
      json = RunUiaCheckboxWorker(req, expectedCancelSeq, checkCancelSeq, enqueueEpoch, deadlineMs, state);
    } catch (const std::exception& ex) {
      const bool wasDispatched = state->phase.load(std::memory_order_acquire) == static_cast<int>(UiaDispatchPhase::Dispatched);
      const PointerObservationData exObs = MakeInvalidPointerObservation({"exception"});
      json = MakeCheckboxJson(
          false,
          wasDispatched ? "outcome_unknown" : "helper_exception",
          ex.what(),
          wasDispatched, false, false, false, false, false,
          req.expectedChecked, req.targetChecked, wasDispatched, !wasDispatched,
          wasDispatched ? "unknown" : "rejected_before_dispatch", "", CheckboxMatchedMeta{}, &exObs);
    } catch (...) {
      const bool wasDispatched = state->phase.load(std::memory_order_acquire) == static_cast<int>(UiaDispatchPhase::Dispatched);
      const PointerObservationData exObs = MakeInvalidPointerObservation({"exception"});
      json = MakeCheckboxJson(
          false,
          wasDispatched ? "outcome_unknown" : "helper_exception",
          "Unknown exception in Windows UIA checkbox worker.",
          wasDispatched, false, false, false, false, false,
          req.expectedChecked, req.targetChecked, wasDispatched, !wasDispatched,
          wasDispatched ? "unknown" : "rejected_before_dispatch", "", CheckboxMatchedMeta{}, &exObs);
    }
    {
      std::lock_guard<std::mutex> lk(state->mu);
      state->resultJson = std::move(json);
      state->done = true;
    }
    state->cv.notify_all();
    gActiveUiaWorkers.fetch_sub(1, std::memory_order_acq_rel);
  });

  const int64_t remainingMs = std::max<int64_t>(50, deadlineMs - NowMs()) + 100;
  const auto waitUntil = std::chrono::steady_clock::now() + std::chrono::milliseconds(remainingMs);
  bool finished = false;
  std::string outJson;
  {
    std::unique_lock<std::mutex> lk(state->mu);
    finished = state->cv.wait_until(lk, waitUntil, [&]() { return state->done; });
    if (finished) {
      outJson = std::move(state->resultJson);
    }
  }

  if (finished) {
    if (uiaThread.joinable()) uiaThread.join();
    return outJson;
  }

  bool abortedBeforeDispatch = false;
  {
    std::lock_guard<std::mutex> plk(gUiaPhaseMutex);
    state->timedOut.store(true, std::memory_order_release);
    int expectedPhase = static_cast<int>(UiaDispatchPhase::PreDispatch);
    abortedBeforeDispatch = state->phase.compare_exchange_strong(
        expectedPhase, static_cast<int>(UiaDispatchPhase::AbortedBeforeDispatch), std::memory_order_acq_rel);
  }
  if (uiaThread.joinable()) uiaThread.detach();

  if (abortedBeforeDispatch) {
    return MakeCheckboxPreErrorJson(
        "operation_timeout",
        "Windows UIA checkbox verification timed out before dispatch.",
        req.expectedChecked,
        req.targetChecked);
  }
  const PointerObservationData timeoutObs = MakeInvalidPointerObservation({"timeout"});
  return MakeCheckboxJson(
      false,
      "outcome_unknown",
      "Windows UIA checkbox Toggle() timed out after dispatch; side effects cannot be ruled out and must not be retried blindly.",
      true, false, false, false, false, false,
      req.expectedChecked, req.targetChecked, true, false,
      "unknown", "timeout", CheckboxMatchedMeta{}, &timeoutObs);
}

void LaunchScopedSetCheckboxAsync(
    const std::string& reqId,
    const std::string& payloadB64,
    uint64_t expectedEmergencySeq,
    uint64_t enqueueEpoch,
    int64_t enqueueMs) {
  auto reply = [&](const std::string& body) {
    EmitJsonLine("{\"id\":\"" + JsonEscape(reqId) + "\",\"result\":" + body + "}");
  };

  std::string utf8;
  if (!DecodeBase64(payloadB64, &utf8)) {
    reply(MakeCheckboxPreErrorJson("invalid_arguments", "invalid base64 payload for set-scoped-checkbox-b64", false, false));
    return;
  }
  CheckboxRequest req{};
  if (!ParseCheckboxRequestKv(utf8, &req) || !req.scopedMode || req.operationId.empty() || req.targetKey.empty() ||
      req.pid == 0 || !req.hasExpectedChecked || !req.hasTargetChecked) {
    reply(MakeCheckboxPreErrorJson("invalid_arguments", "invalid fields for set-scoped-checkbox-b64", req.expectedChecked, req.targetChecked));
    return;
  }
  if (req.windowTitle.empty() && req.windowIdentifier.empty() && req.windowNativeHandle == 0) {
    reply(MakeCheckboxPreErrorJson("missing_target_identity", "Windows UIA set-scoped-checkbox-b64 requires window identity.", req.expectedChecked, req.targetChecked));
    return;
  }
  if (req.elementIdentifier.empty() && req.elementTitle.empty()) {
    reply(MakeCheckboxPreErrorJson("missing_target_identity", "Windows UIA set-scoped-checkbox-b64 requires element identity.", req.expectedChecked, req.targetChecked));
    return;
  }
  ScopedUiaRegistry* reg = GetScopedUiaRegistry();
  if (reg->globalEmergencySeq.load(std::memory_order_acquire) != expectedEmergencySeq) {
    reply(MakeCheckboxPreErrorJson("cancelled", "Scoped UIA operation was cancelled prior to launch.", req.expectedChecked, req.targetChecked));
    return;
  }
  const int64_t baseMs = enqueueMs > 0 ? enqueueMs : NowMs();
  const int64_t deadlineMs = baseMs + req.timeoutMs;
  if (NowMs() >= deadlineMs) {
    reply(MakeCheckboxPreErrorJson("operation_timeout", "Scoped UIA operation expired before launch.", req.expectedChecked, req.targetChecked));
    return;
  }
  if (gActiveUiaWorkers.load(std::memory_order_acquire) >= 1 || gInjectionActive.load(std::memory_order_acquire)) {
    reply(MakeCheckboxPreErrorJson("control_busy", "Exclusive desktop control operation is active.", req.expectedChecked, req.targetChecked));
    return;
  }
  if (gFaultListenerLost.load(std::memory_order_acquire) || !IsDaemonListenerHealthy()) {
    reply(MakeCheckboxPreErrorJson("input_listener_unavailable", "Windows physical input monitor is unhealthy.", req.expectedChecked, req.targetChecked));
    return;
  }
  if (!IsInputDesktopAccessible()) {
    reply(MakeCheckboxPreErrorJson("input_desktop_unavailable", "Windows interactive input desktop is unavailable.", req.expectedChecked, req.targetChecked));
    return;
  }
  {
    TakeoverSignalStore* store = GetTakeoverSignalStore();
    std::lock_guard<std::mutex> rlk(store->resolveMu);
    const uint64_t curWatchGen = gActiveWatchGen.load(std::memory_order_acquire);
    const uint64_t curProd = gProducerState.load(std::memory_order_acquire);
    const uint64_t curProdSeq = (UnpackGen(curProd) == curWatchGen) ? UnpackSeq(curProd) : 0;
    const uint64_t maxKnownSeq = (store->activeGen == curWatchGen) ? std::max(store->latestResolvedSeq, curProdSeq) : curProdSeq;
    if (!req.hasBaselineSignalSeq || req.baselineMonitorGen == 0 ||
        req.baselineMonitorGen != curWatchGen || req.baselineSignalSeq > maxKnownSeq) {
      reply(MakeCheckboxPreErrorJson(
          "takeover_signal_evidence_inconsistent",
          "Windows set-scoped-checkbox-b64 requires consistent baseline_signal_seq and baseline_monitor_gen.",
          req.expectedChecked,
          req.targetChecked));
      return;
    }
  }

  auto state = std::make_shared<UiaCheckboxSharedState>();
  {
    std::lock_guard<std::mutex> slk(reg->mu);
    if (reg->globalEmergencySeq.load(std::memory_order_acquire) != expectedEmergencySeq ||
        reg->cancelledOpIds.count(req.operationId) > 0) {
      reply(MakeCheckboxPreErrorJson("cancelled", "Scoped UIA operation was cancelled before registration.", req.expectedChecked, req.targetChecked));
      return;
    }
    if (reg->activeWorkers >= kMaxConcurrentScopedUiaWorkers) {
      reply(MakeCheckboxPreErrorJson("control_busy", "Maximum concurrent Windows UIA scoped workers reached.", req.expectedChecked, req.targetChecked));
      return;
    }
    if (reg->activeTargetKeys.count(req.targetKey) > 0) {
      reply(MakeCheckboxPreErrorJson("target_window_conflict", "Target window already has an active concurrent Windows UIA operation.", req.expectedChecked, req.targetChecked));
      return;
    }
    reg->activeTargetKeys.insert(req.targetKey);
    reg->states[req.operationId] = state;
    reg->activeWorkers += 1;
    gScopedActiveOpsCount.fetch_add(1, std::memory_order_acq_rel);
  }

  std::thread([reg, reqId, req, expectedEmergencySeq, enqueueEpoch, deadlineMs, state]() {
    struct ScopedActiveOpsDecGuard {
      ~ScopedActiveOpsDecGuard() {
        gScopedActiveOpsCount.fetch_sub(1, std::memory_order_acq_rel);
      }
    } activeOpsDecGuard;
    std::string body;
    try {
      body = RunUiaCheckboxWorker(req, 0, false, enqueueEpoch, deadlineMs, state, expectedEmergencySeq);
    } catch (const std::exception& ex) {
      const bool wasDispatched = state->phase.load(std::memory_order_acquire) == static_cast<int>(UiaDispatchPhase::Dispatched);
      const PointerObservationData exObs = MakeInvalidPointerObservation({"exception"});
      body = MakeCheckboxJson(
          false,
          wasDispatched ? "outcome_unknown" : "helper_exception",
          ex.what(),
          wasDispatched, false, false, false, false, false,
          req.expectedChecked, req.targetChecked, wasDispatched, !wasDispatched,
          wasDispatched ? "unknown" : "rejected_before_dispatch", "", CheckboxMatchedMeta{}, &exObs);
    } catch (...) {
      const bool wasDispatched = state->phase.load(std::memory_order_acquire) == static_cast<int>(UiaDispatchPhase::Dispatched);
      const PointerObservationData exObs = MakeInvalidPointerObservation({"exception"});
      body = MakeCheckboxJson(
          false,
          wasDispatched ? "outcome_unknown" : "helper_exception",
          "Unknown exception in concurrent Windows UIA scoped worker.",
          wasDispatched, false, false, false, false, false,
          req.expectedChecked, req.targetChecked, wasDispatched, !wasDispatched,
          wasDispatched ? "unknown" : "rejected_before_dispatch", "", CheckboxMatchedMeta{}, &exObs);
    }
    EmitJsonLine("{\"id\":\"" + JsonEscape(reqId) + "\",\"result\":" + body + "}");
    {
      std::lock_guard<std::mutex> slk(reg->mu);
      auto it = reg->states.find(req.operationId);
      if (it != reg->states.end() && it->second == state) {
        reg->states.erase(it);
      }
      reg->activeTargetKeys.erase(req.targetKey);
      reg->activeWorkers -= 1;
    }
    reg->doneCv.notify_all();
  }).detach();
}

std::string QueryPointerTargetWindowJson() {
  double x = gLastPhysMouseX.load(std::memory_order_relaxed);
  double y = gLastPhysMouseY.load(std::memory_order_relaxed);
  POINT pt{0, 0};
  if (std::isfinite(x) && std::isfinite(y)) {
    pt.x = static_cast<LONG>(std::llround(x));
    pt.y = static_cast<LONG>(std::llround(y));
  } else if (!GetCursorPos(&pt)) {
    return "{\"ok\":true,\"pointerWindow\":{\"valid\":false,\"ambiguous\":false,\"pid\":0,\"window_id\":0}}";
  }
  const PointerHitResult hit = HitTestPointerWindowAtPoint(pt.x, pt.y);
  std::ostringstream oss;
  oss << "{\"ok\":true,\"pointerWindow\":{\"valid\":" << ((hit.valid && !hit.ambiguous) ? "true" : "false")
      << ",\"ambiguous\":" << (hit.ambiguous ? "true" : "false")
      << ",\"pid\":" << hit.pid
      << ",\"window_id\":" << hit.windowId << "}}";
  return oss.str();
}

std::string HandleHitTestPointCommand(const std::vector<std::string>& cmdArgs) {
  if (!IsInputDesktopAccessible()) {
    return "{\"ok\":true,\"pointerWindow\":{\"valid\":false,\"ambiguous\":true,\"pid\":0,\"window_id\":0}}";
  }
  int px = 0;
  int py = 0;
  if (cmdArgs.size() < 3 || !ParseStrictInt(cmdArgs[1], &px) || !ParseStrictInt(cmdArgs[2], &py)) {
    return MakeErrorJson("invalid_arguments", "hit-test-point requires <px> <py> [excludeHwnd]");
  }
  uint64_t excludeHwnd = 0;
  if (cmdArgs.size() >= 4 && !cmdArgs[3].empty() && cmdArgs[3] != "0") {
    if (!ParseStrictUInt64(cmdArgs[3], &excludeHwnd)) {
      return MakeErrorJson("invalid_arguments", "hit-test-point invalid excludeHwnd");
    }
  }
  const PointerHitResult hit = HitTestPointerWindowAtPoint(static_cast<LONG>(px), static_cast<LONG>(py), excludeHwnd);
  std::ostringstream oss;
  oss << "{\"ok\":true,\"pointerWindow\":{\"valid\":" << ((hit.valid && !hit.ambiguous) ? "true" : "false")
      << ",\"ambiguous\":" << (hit.ambiguous ? "true" : "false")
      << ",\"pid\":" << hit.pid
      << ",\"window_id\":" << hit.windowId << "}}";
  return oss.str();
}

std::string HandleSetOverlayHwndsCommand(const std::vector<std::string>& cmdArgs) {
  OverlayHwndRegistry* reg = GetOverlayHwndRegistry();
  DWORD hostPid = 0;
  if (cmdArgs.size() >= 2) {
    uint64_t parsedPid = 0;
    if (ParseStrictUInt64(cmdArgs[1], &parsedPid) && parsedPid <= std::numeric_limits<DWORD>::max()) {
      hostPid = static_cast<DWORD>(parsedPid);
    }
  }
  std::unordered_set<uint64_t> nextHwnds;
  if (cmdArgs.size() >= 3 && !cmdArgs[2].empty()) {
    const std::string& csv = cmdArgs[2];
    size_t pos = 0;
    while (pos <= csv.size() && nextHwnds.size() < 16) {
      size_t comma = csv.find(',', pos);
      std::string tok = (comma == std::string::npos) ? csv.substr(pos) : csv.substr(pos, comma - pos);
      uint64_t h = 0;
      if (!tok.empty() && ParseStrictUInt64(tok, &h) && h > 0) {
        nextHwnds.insert(h);
      }
      if (comma == std::string::npos) break;
      pos = comma + 1;
    }
  }
  {
    std::lock_guard<std::mutex> lk(reg->mu);
    if (hostPid != 0) reg->hostPid = hostPid;
    reg->clickThroughHwnds = std::move(nextHwnds);
  }
  return "{\"ok\":true}";
}

std::string HandleSetScopedWatchCommand(const std::vector<std::string>& cmdArgs) {
  const bool active = cmdArgs.size() >= 2 && (cmdArgs[1] == "1" || cmdArgs[1] == "true");
  TakeoverSignalStore* store = GetTakeoverSignalStore();
  uint64_t gen = 0;
  uint64_t latestSeq = 0;
  {
    std::lock_guard<std::mutex> rlk(store->resolveMu);
    if (active) {
      gen = gActiveWatchGen.load(std::memory_order_acquire);
      if (gen == 0) {
        gen = gNextTakeoverGen.fetch_add(1, std::memory_order_acq_rel) + 1;
        ResetTakeoverQueuesLocked(store, gen);
        gActiveWatchGen.store(gen, std::memory_order_release);
      }
      DrainRawTakeoverSignalsLocked(store);
      const uint64_t prod = gProducerState.load(std::memory_order_acquire);
      const uint64_t prodSeq = (UnpackGen(prod) == gen) ? UnpackSeq(prod) : 0;
      latestSeq = std::max(store->latestResolvedSeq, prodSeq);
    } else {
      gActiveWatchGen.store(0, std::memory_order_release);
      gNextTakeoverGen.fetch_add(1, std::memory_order_acq_rel);
      ResetTakeoverQueuesLocked(store, 0);
      gen = 0;
      latestSeq = 0;
    }
  }
  std::ostringstream oss;
  oss << "{\"ok\":true,\"watchActive\":" << (gen != 0 ? "true" : "false")
      << ",\"monitorGen\":" << gen
      << ",\"latestSeq\":" << latestSeq << "}";
  return oss.str();
}

std::string HandleDrainTakeoverSignalsCommand(const std::vector<std::string>& cmdArgs) {
  uint64_t afterSeq = 0;
  uint64_t expectedGen = 0;
  bool activateWatch = false;
  if (cmdArgs.size() >= 2 && !ParseStrictUInt64(cmdArgs[1], &afterSeq)) {
    return MakeErrorJson("invalid_arguments", "invalid afterSeq for drain-takeover-signals");
  }
  if (cmdArgs.size() >= 3 && !ParseStrictUInt64(cmdArgs[2], &expectedGen)) {
    return MakeErrorJson("invalid_arguments", "invalid expectedMonitorGen for drain-takeover-signals");
  }
  if (cmdArgs.size() >= 4) {
    activateWatch = (cmdArgs[3] == "1" || cmdArgs[3] == "true");
  }

  TakeoverSignalStore* store = GetTakeoverSignalStore();
  std::vector<ResolvedTakeoverSignal> outSignals;
  uint64_t currentGen = 0;
  uint64_t latestSeq = 0;
  uint64_t nextSeq = afterSeq;
  bool overflowed = false;
  bool genMismatch = false;

  {
    std::lock_guard<std::mutex> rlk(store->resolveMu);
    uint64_t activeGen = gActiveWatchGen.load(std::memory_order_acquire);
    uint64_t effectiveAfterSeq = afterSeq;
    if (activateWatch && activeGen == 0) {
      // Fresh watch activation: allocate monotonic generation, reset queue for newGen, publish gActiveWatchGen,
      // then IMMEDIATELY drain so any concurrent first signal arriving during activation is NEVER swallowed!
      activeGen = gNextTakeoverGen.fetch_add(1, std::memory_order_acq_rel) + 1;
      ResetTakeoverQueuesLocked(store, activeGen);
      gActiveWatchGen.store(activeGen, std::memory_order_release);
      effectiveAfterSeq = 0;
      nextSeq = 0;
    }

    currentGen = activeGen;
    if (activeGen == 0) {
      genMismatch = true;
      latestSeq = 0;
    } else {
      DrainRawTakeoverSignalsLocked(store);
      const uint64_t stillGen = gActiveWatchGen.load(std::memory_order_acquire);
      if (stillGen != activeGen) {
        currentGen = stillGen;
        genMismatch = true;
        latestSeq = 0;
      } else {
        const uint64_t prod = gProducerState.load(std::memory_order_acquire);
        const uint64_t prodSeq = (UnpackGen(prod) == activeGen) ? UnpackSeq(prod) : 0;
        latestSeq = std::max(store->latestResolvedSeq, prodSeq);
        genMismatch = (expectedGen > 0 && expectedGen != activeGen);
        if (effectiveAfterSeq > latestSeq) {
          genMismatch = true;
        } else {
          const uint64_t rawOvGen = gRawRingOverflowGen.load(std::memory_order_acquire);
          const uint64_t rawOvSeq = gRawRingOverflowSeq.load(std::memory_order_acquire);
          if (rawOvGen == activeGen && rawOvSeq > effectiveAfterSeq) {
            overflowed = true;
          } else if (!store->resolved.empty()) {
            if (store->resolved.front().seq > (effectiveAfterSeq + 1)) {
              overflowed = true;
            }
          } else if (store->latestResolvedSeq > effectiveAfterSeq) {
            overflowed = true;
          }
          if (!overflowed && !genMismatch) {
            for (const auto& s : store->resolved) {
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

  std::ostringstream oss;
  oss << "{\"ok\":true"
      << ",\"monitorGen\":" << currentGen
      << ",\"nextSeq\":" << nextSeq
      << ",\"latestSeq\":" << latestSeq
      << ",\"overflowed\":" << (overflowed ? "true" : "false")
      << ",\"monitorGenMismatch\":" << (genMismatch ? "true" : "false")
      << ",\"signals\":[";
  for (size_t i = 0; i < outSignals.size(); ++i) {
    if (i > 0) oss << ",";
    const auto& s = outSignals[i];
    oss << "{\"seq\":" << s.seq
        << ",\"monitorGen\":" << s.monitorGen
        << ",\"kind\":\"" << PreemptKindToString(s.kind) << "\""
        << ",\"eventTimeTargetProven\":" << (s.eventTimeTargetProven ? "true" : "false");
    if (s.hasPointerHit) {
      oss << ",\"hitWindow\":{\"valid\":" << (s.hitValid ? "true" : "false")
          << ",\"ambiguous\":" << (s.hitAmbiguous ? "true" : "false")
          << ",\"pid\":" << s.hitPid
          << ",\"window_id\":" << s.hitWindowId << "}";
    } else {
      oss << ",\"hitWindow\":null";
    }
    oss << ",\"fgWindow\":{\"valid\":" << (s.fgValid ? "true" : "false")
        << ",\"ambiguous\":" << (s.fgAmbiguous ? "true" : "false")
        << ",\"pid\":" << s.fgPid
        << ",\"window_id\":" << s.fgWindowId << "}}";
  }
  oss << "]}";
  return oss.str();
}

std::string ExecuteCommandArgs(
    const std::vector<std::string>& args,
    uint64_t expectedCancelSeq = 0,
    bool checkCancelSeq = false,
    uint64_t enqueueEpoch = 0,
    int64_t enqueueMs = 0) {
  if (args.empty()) {
    return MakeErrorJson("invalid_arguments", "missing command");
  }
  const std::string& cmd = args[0];

  if (cmd == "status") {
    return BuildStatusJson();
  }
  if (cmd == "foreground") {
    const ForegroundWindowInfo fg = IsInputDesktopAccessible() ? QueryForegroundWindow() : ForegroundWindowInfo{};
    return "{\"ok\":true,\"foregroundWindow\":" + ForegroundWindowJson(fg) + "}";
  }
  if (cmd == "hit-test-point") {
    return HandleHitTestPointCommand(args);
  }
  if (cmd == "cancel") {
    {
      std::lock_guard<std::mutex> plk(gUiaPhaseMutex);
      gCancelSeq.fetch_add(1, std::memory_order_acq_rel);
      gCancelRequested.store(true, std::memory_order_release);
      gControlEpoch.fetch_add(1, std::memory_order_acq_rel);
      SignalUiaCancelLocked();
    }
    ReleaseReport rep;
    bool releaseDeferred = false;
    {
      std::unique_lock<std::mutex> lk(gInjectMutex, std::try_to_lock);
      if (lk.owns_lock()) {
        rep = EmergencyReleaseLedgerLocked();
      } else {
        // Worker thread holds gInjectMutex and will release within <=4ms upon seeing gCancelRequested.
        releaseDeferred = true;
      }
    }
    return "{\"ok\":true,\"cancelSignaled\":true,\"releaseDeferred\":" +
           std::string(releaseDeferred ? "true" : "false") +
           ",\"releaseIncomplete\":" + std::string(rep.incomplete ? "true" : "false") +
           ",\"controlEpoch\":" + std::to_string(gControlEpoch.load(std::memory_order_acquire)) +
           ",\"releasedInputs\":" + MakeStringArrayJson(rep.released) + "}";
  }
  if (cmd == "emergency-release") {
    {
      std::lock_guard<std::mutex> plk(gUiaPhaseMutex);
      gCancelSeq.fetch_add(1, std::memory_order_acq_rel);
      gCancelRequested.store(true, std::memory_order_release);
      gControlEpoch.fetch_add(1, std::memory_order_acq_rel);
      SignalUiaCancelLocked();
    }
    ReleaseReport rep;
    {
      std::lock_guard<std::mutex> lk(gInjectMutex);
      rep = EmergencyReleaseLedgerLocked();
    }
    return "{\"ok\":" + std::string(rep.incomplete ? "false" : "true") +
           ",\"releaseIncomplete\":" + std::string(rep.incomplete ? "true" : "false") +
           ",\"controlEpoch\":" + std::to_string(gControlEpoch.load(std::memory_order_acquire)) +
           ",\"releasedInputs\":" + MakeStringArrayJson(rep.released) + "}";
  }

  // Handle direct UIA checkbox command BEFORE gInjectMutex / gCancelRequested reset so
  // EmergencyRelease never blocks on cross-process UIA IPC and cancel signals cannot be swallowed (P0-2 & P0-3).
  if (cmd == "set-checkbox-b64" && args.size() == 2) {
    const uint64_t effectiveEpoch = enqueueEpoch != 0 ? enqueueEpoch : gControlEpoch.load(std::memory_order_acquire);
    return HandleSetCheckboxCommand(args[1], expectedCancelSeq, checkCancelSeq, effectiveEpoch, enqueueMs);
  }

  const std::string preflightErr = PreflightDaemonCheck();
  if (!preflightErr.empty()) {
    return preflightErr;
  }

  std::unique_lock<std::mutex> lock(gInjectMutex, std::try_to_lock);
  if (!lock.owns_lock()) {
    return MakeErrorJson("control_busy", "Another desktop control input action is currently in progress.");
  }

  if (checkCancelSeq && gCancelSeq.load(std::memory_order_acquire) != expectedCancelSeq) {
    return MakeAbortJson(gControlEpoch.load(std::memory_order_acquire), ReleaseReport{});
  }

  const uint64_t myEpoch = gControlEpoch.load(std::memory_order_acquire);
  gCancelRequested.store(false, std::memory_order_release);

  InjectionScopeGuard scope;

  if (cmd == "move" && args.size() == 3) {
    double x = 0.0, y = 0.0;
    if (!ParseFiniteDouble(args[1], &x) || !ParseFiniteDouble(args[2], &y)) {
      return MakeErrorJson("invalid_arguments", "x and y must be finite numbers");
    }
    if (IsPointUipiBlocked(x, y)) {
      return MakeErrorJson("uipi_elevated_target",
                           "Target window is elevated (High Integrity); Windows UIPI blocks mouse move input.");
    }
    std::vector<INPUT> inputs;
    AppendMouseMove(inputs, x, y);
    if (!SendInputsChecked(inputs, EchoMode::Mouse)) {
      auto rep = EmergencyReleaseLedgerLocked();
      if (gFaultListenerLost.load(std::memory_order_acquire)) return MakeAbortJson(myEpoch, rep);
      return MakeErrorJson("send_input_failed", "SendInput failed (target window may be elevated / UIPI blocked).");
    }
    if (IsInjectionAborted(myEpoch)) return MakeAbortJson(myEpoch, EmergencyReleaseLedgerLocked());
    std::ostringstream oss;
    oss << "{\"ok\":true,\"x\":" << x << ",\"y\":" << y << ",\"controlEpoch\":" << gControlEpoch.load() << "}";
    return oss.str();
  }

  if (cmd == "click" && args.size() >= 3) {
    double x = 0.0, y = 0.0;
    int button = 0;
    int clickCount = 1;
    uint32_t modMask = 0u;
    if (!ParseFiniteDouble(args[1], &x) || !ParseFiniteDouble(args[2], &y) ||
        (args.size() >= 4 && !ParseStrictInt(args[3], &button)) ||
        (args.size() >= 5 && !ParseStrictInt(args[4], &clickCount)) ||
        (args.size() >= 6 && !ParseStrictUInt32(args[5], &modMask))) {
      return MakeErrorJson("invalid_arguments", "invalid click coordinates or numeric options");
    }
    clickCount = std::clamp(clickCount, 1, 3);
    bool restoreCursor = args.size() >= 7 && (args[6] == "1" || args[6] == "true");

    if (IsPointUipiBlocked(x, y)) {
      return MakeErrorJson("uipi_elevated_target",
                           "Target window is elevated (High Integrity); Windows UIPI blocks input from a non-elevated process.");
    }

    DWORD downFlag = MOUSEEVENTF_LEFTDOWN;
    DWORD upFlag = MOUSEEVENTF_LEFTUP;
    uint32_t btnBit = kBtnLeft;
    if (button == 1) {
      downFlag = MOUSEEVENTF_RIGHTDOWN;
      upFlag = MOUSEEVENTF_RIGHTUP;
      btnBit = kBtnRight;
    } else if (button == 2) {
      downFlag = MOUSEEVENTF_MIDDLEDOWN;
      upFlag = MOUSEEVENTF_MIDDLEUP;
      btnBit = kBtnMiddle;
    }

    POINT savedPt{0, 0};
    GetCursorPos(&savedPt);

    std::vector<INPUT> moveIn;
    AppendMouseMove(moveIn, x, y);
    if (!SendInputsChecked(moveIn, EchoMode::Mouse)) {
      auto rep = EmergencyReleaseLedgerLocked();
      if (gFaultListenerLost.load(std::memory_order_acquire)) return MakeAbortJson(myEpoch, rep);
      return MakeErrorJson("send_input_failed", "SendInput move failed.");
    }
    if (!SleepInterruptibleMs(8, myEpoch)) return MakeAbortJson(myEpoch, EmergencyReleaseLedgerLocked());

    if (modMask != 0) {
      if (!SendModifiersDownTracked(modMask, EchoMode::Keyboard)) {
        auto rep = EmergencyReleaseLedgerLocked();
        if (gFaultListenerLost.load(std::memory_order_acquire)) return MakeAbortJson(myEpoch, rep);
        return MakeErrorJson("send_input_failed", "SendInput modifier down failed.",
                             "\"releasedInputs\":" + MakeStringArrayJson(rep.released));
      }
      if (!SleepInterruptibleMs(6, myEpoch)) return MakeAbortJson(myEpoch, EmergencyReleaseLedgerLocked());
    }

    for (int i = 0; i < clickCount; ++i) {
      if (IsInjectionAborted(myEpoch)) return MakeAbortJson(myEpoch, EmergencyReleaseLedgerLocked());
      std::vector<INPUT> downIn;
      INPUT d{};
      d.type = INPUT_MOUSE;
      d.mi.dwFlags = downFlag;
      downIn.push_back(d);
      gLedger.mouseButtonsMask |= btnBit;
      const SendInputsOutcome downOut = SendInputsCheckedEx(downIn, EchoMode::None);
      if (!downOut.ok) {
        if (downOut.sent == 0) gLedger.mouseButtonsMask &= ~btnBit;
        auto rep = EmergencyReleaseLedgerLocked();
        return MakeErrorJson("send_input_failed", "SendInput click down failed (possible UIPI block).",
                             "\"releasedInputs\":" + MakeStringArrayJson(rep.released));
      }

      bool okWait = SleepInterruptibleMs(12, myEpoch);
      std::vector<INPUT> upIn;
      INPUT u{};
      u.type = INPUT_MOUSE;
      u.mi.dwFlags = upFlag;
      upIn.push_back(u);
      if (SendInputsChecked(upIn, EchoMode::None)) {
        gLedger.mouseButtonsMask &= ~btnBit;
      } else {
        auto rep = EmergencyReleaseLedgerLocked();
        return MakeErrorJson("release_failed", "SendInput click up failed; button may still be held.",
                             "\"releasedInputs\":" + MakeStringArrayJson(rep.released) +
                                 ",\"releaseIncomplete\":" + (rep.incomplete ? "true" : "false"));
      }

      if (!okWait || IsInjectionAborted(myEpoch)) return MakeAbortJson(myEpoch, EmergencyReleaseLedgerLocked());
      if (i + 1 < clickCount && !SleepInterruptibleMs(25, myEpoch)) {
        return MakeAbortJson(myEpoch, EmergencyReleaseLedgerLocked());
      }
    }

    if (modMask != 0) {
      SleepInterruptibleMs(6, myEpoch);
      if (!SendModifiersUpTracked(modMask)) {
        auto rep = EmergencyReleaseLedgerLocked();
        return MakeErrorJson("release_failed", "SendInput modifier up failed; modifier may still be held.",
                             "\"releasedInputs\":" + MakeStringArrayJson(rep.released) +
                                 ",\"releaseIncomplete\":" + (rep.incomplete ? "true" : "false"));
      }
    }

    bool cursorRestored = false;
    if (restoreCursor && CanSafelyRestoreCursor(myEpoch, x, y)) {
      std::vector<INPUT> backIn;
      AppendMouseMove(backIn, static_cast<double>(savedPt.x), static_cast<double>(savedPt.y));
      cursorRestored = SendInputsChecked(backIn, EchoMode::None);
    }

    if (IsInjectionAborted(myEpoch)) return MakeAbortJson(myEpoch, EmergencyReleaseLedgerLocked());
    std::ostringstream oss;
    oss << "{\"ok\":true,\"x\":" << x << ",\"y\":" << y << ",\"clickCount\":" << clickCount
        << ",\"cursorRestored\":" << (cursorRestored ? "true" : "false")
        << ",\"controlEpoch\":" << gControlEpoch.load() << "}";
    return oss.str();
  }

  if (cmd == "drag" && args.size() >= 5) {
    double fromX = 0.0, fromY = 0.0, toX = 0.0, toY = 0.0;
    int button = 0;
    int durationMs = 400;
    uint32_t modMask = 0u;
    if (!ParseFiniteDouble(args[1], &fromX) || !ParseFiniteDouble(args[2], &fromY) ||
        !ParseFiniteDouble(args[3], &toX) || !ParseFiniteDouble(args[4], &toY) ||
        (args.size() >= 6 && !ParseStrictInt(args[5], &button)) ||
        (args.size() >= 7 && !ParseStrictInt(args[6], &durationMs)) ||
        (args.size() >= 8 && !ParseStrictUInt32(args[7], &modMask))) {
      return MakeErrorJson("invalid_arguments", "invalid drag coordinates or numeric options");
    }
    durationMs = std::clamp(durationMs, 80, 3000);
    bool restoreCursor = args.size() >= 9 && (args[8] == "1" || args[8] == "true");

    if (IsPointUipiBlocked(fromX, fromY) || IsPointUipiBlocked(toX, toY)) {
      return MakeErrorJson("uipi_elevated_target",
                           "Target window is elevated (High Integrity); Windows UIPI blocks drag input.");
    }

    DWORD downFlag = MOUSEEVENTF_LEFTDOWN;
    DWORD upFlag = MOUSEEVENTF_LEFTUP;
    uint32_t btnBit = kBtnLeft;
    if (button == 1) {
      downFlag = MOUSEEVENTF_RIGHTDOWN;
      upFlag = MOUSEEVENTF_RIGHTUP;
      btnBit = kBtnRight;
    } else if (button == 2) {
      downFlag = MOUSEEVENTF_MIDDLEDOWN;
      upFlag = MOUSEEVENTF_MIDDLEUP;
      btnBit = kBtnMiddle;
    }

    const int steps = std::clamp(durationMs / 14, 4, 220);
    const int stepMs = std::max(4, durationMs / steps);

    POINT savedPt{0, 0};
    GetCursorPos(&savedPt);

    std::vector<INPUT> moveIn;
    AppendMouseMove(moveIn, fromX, fromY);
    if (!SendInputsChecked(moveIn, EchoMode::Mouse)) {
      auto rep = EmergencyReleaseLedgerLocked();
      if (gFaultListenerLost.load(std::memory_order_acquire)) return MakeAbortJson(myEpoch, rep);
      return MakeErrorJson("send_input_failed", "SendInput move before drag failed.");
    }
    if (!SleepInterruptibleMs(10, myEpoch)) return MakeAbortJson(myEpoch, EmergencyReleaseLedgerLocked());

    if (modMask != 0) {
      if (!SendModifiersDownTracked(modMask, EchoMode::Keyboard)) {
        auto rep = EmergencyReleaseLedgerLocked();
        if (gFaultListenerLost.load(std::memory_order_acquire)) return MakeAbortJson(myEpoch, rep);
        return MakeErrorJson("send_input_failed", "SendInput modifier down failed.",
                             "\"releasedInputs\":" + MakeStringArrayJson(rep.released));
      }
      if (!SleepInterruptibleMs(6, myEpoch)) return MakeAbortJson(myEpoch, EmergencyReleaseLedgerLocked());
    }

    gLedger.mouseButtonsMask |= btnBit;
    {
      std::vector<INPUT> downIn;
      INPUT d{};
      d.type = INPUT_MOUSE;
      d.mi.dwFlags = downFlag;
      downIn.push_back(d);
      const SendInputsOutcome downOut = SendInputsCheckedEx(downIn, EchoMode::None);
      if (!downOut.ok) {
        if (downOut.sent == 0) gLedger.mouseButtonsMask &= ~btnBit;
        auto rep = EmergencyReleaseLedgerLocked();
        return MakeErrorJson("send_input_failed", "SendInput drag down failed.",
                             "\"releasedInputs\":" + MakeStringArrayJson(rep.released));
      }
    }

    for (int i = 1; i <= steps; ++i) {
      if (!SleepInterruptibleMs(stepMs, myEpoch)) {
        return MakeAbortJson(myEpoch, EmergencyReleaseLedgerLocked());
      }
      if ((i % 8) == 0 && !IsInputDesktopAccessible()) {
        auto rep = EmergencyReleaseLedgerLocked();
        return MakeErrorJson("input_desktop_unavailable", "Windows input desktop became locked during drag; halted and released.",
                             "\"releasedInputs\":" + MakeStringArrayJson(rep.released));
      }
      const double t = static_cast<double>(i) / static_cast<double>(steps);
      const double ix = fromX + (toX - fromX) * t;
      const double iy = fromY + (toY - fromY) * t;
      std::vector<INPUT> stepIn;
      AppendMouseMove(stepIn, ix, iy);
      const EchoMode stepEcho = ((i % 16) == 0) ? EchoMode::Mouse : EchoMode::None;
      if (!SendInputsChecked(stepIn, stepEcho)) {
        auto rep = EmergencyReleaseLedgerLocked();
        if (gFaultListenerLost.load(std::memory_order_acquire)) return MakeAbortJson(myEpoch, rep);
        return MakeErrorJson("send_input_failed", "SendInput drag step failed.",
                             "\"releasedInputs\":" + MakeStringArrayJson(rep.released));
      }
    }

    {
      std::vector<INPUT> upIn;
      INPUT u{};
      u.type = INPUT_MOUSE;
      u.mi.dwFlags = upFlag;
      upIn.push_back(u);
      if (SendInputsChecked(upIn, EchoMode::None)) {
        gLedger.mouseButtonsMask &= ~btnBit;
      } else {
        auto rep = EmergencyReleaseLedgerLocked();
        return MakeErrorJson("release_failed", "SendInput drag up failed; button may still be held.",
                             "\"releasedInputs\":" + MakeStringArrayJson(rep.released) +
                                 ",\"releaseIncomplete\":" + (rep.incomplete ? "true" : "false"));
      }
    }

    if (modMask != 0) {
      SleepInterruptibleMs(6, myEpoch);
      if (!SendModifiersUpTracked(modMask)) {
        auto rep = EmergencyReleaseLedgerLocked();
        return MakeErrorJson("release_failed", "SendInput drag modifier up failed.",
                             "\"releasedInputs\":" + MakeStringArrayJson(rep.released) +
                                 ",\"releaseIncomplete\":" + (rep.incomplete ? "true" : "false"));
      }
    }

    bool cursorRestored = false;
    if (restoreCursor && CanSafelyRestoreCursor(myEpoch, toX, toY)) {
      std::vector<INPUT> backIn;
      AppendMouseMove(backIn, static_cast<double>(savedPt.x), static_cast<double>(savedPt.y));
      cursorRestored = SendInputsChecked(backIn, EchoMode::None);
    }

    if (IsInjectionAborted(myEpoch)) return MakeAbortJson(myEpoch, EmergencyReleaseLedgerLocked());
    std::ostringstream oss;
    oss << "{\"ok\":true,\"fromX\":" << fromX << ",\"fromY\":" << fromY
        << ",\"toX\":" << toX << ",\"toY\":" << toY << ",\"steps\":" << steps
        << ",\"cursorRestored\":" << (cursorRestored ? "true" : "false")
        << ",\"controlEpoch\":" << gControlEpoch.load() << "}";
    return oss.str();
  }

  if (cmd == "scroll" && args.size() >= 5) {
    double x = 0.0, y = 0.0, deltaX = 0.0, deltaY = 0.0;
    if (!ParseFiniteDouble(args[1], &x) || !ParseFiniteDouble(args[2], &y) ||
        !ParseFiniteDouble(args[3], &deltaX) || !ParseFiniteDouble(args[4], &deltaY)) {
      return MakeErrorJson("invalid_arguments", "scroll coordinates and deltas must be finite numbers");
    }
    bool restoreCursor = args.size() >= 6 && (args[5] == "1" || args[5] == "true");

    if (IsPointUipiBlocked(x, y)) {
      return MakeErrorJson("uipi_elevated_target",
                           "Target window is elevated (High Integrity); Windows UIPI blocks scroll input.");
    }

    POINT savedPt{0, 0};
    GetCursorPos(&savedPt);

    std::vector<INPUT> moveIn;
    AppendMouseMove(moveIn, x, y);
    if (!SendInputsChecked(moveIn, EchoMode::Mouse)) {
      auto rep = EmergencyReleaseLedgerLocked();
      if (gFaultListenerLost.load(std::memory_order_acquire)) return MakeAbortJson(myEpoch, rep);
      return MakeErrorJson("send_input_failed", "SendInput move before scroll failed.");
    }
    if (!SleepInterruptibleMs(8, myEpoch)) return MakeAbortJson(myEpoch, EmergencyReleaseLedgerLocked());

    std::vector<INPUT> scrollIn;
    if (std::fabs(deltaY) > 0.001) {
      INPUT in{};
      in.type = INPUT_MOUSE;
      in.mi.dwFlags = MOUSEEVENTF_WHEEL;
      in.mi.mouseData = static_cast<DWORD>(static_cast<LONG>(std::llround(-deltaY)));
      scrollIn.push_back(in);
    }
    if (std::fabs(deltaX) > 0.001) {
      INPUT in{};
      in.type = INPUT_MOUSE;
      in.mi.dwFlags = MOUSEEVENTF_HWHEEL;
      in.mi.mouseData = static_cast<DWORD>(static_cast<LONG>(std::llround(deltaX)));
      scrollIn.push_back(in);
    }
    if (!SendInputsChecked(scrollIn, EchoMode::None)) {
      return MakeErrorJson("send_input_failed", "SendInput scroll failed.");
    }

    bool cursorRestored = false;
    if (restoreCursor && CanSafelyRestoreCursor(myEpoch, x, y)) {
      std::vector<INPUT> backIn;
      AppendMouseMove(backIn, static_cast<double>(savedPt.x), static_cast<double>(savedPt.y));
      cursorRestored = SendInputsChecked(backIn, EchoMode::None);
    }
    if (IsInjectionAborted(myEpoch)) return MakeAbortJson(myEpoch, EmergencyReleaseLedgerLocked());

    std::ostringstream oss;
    oss << "{\"ok\":true,\"x\":" << x << ",\"y\":" << y
        << ",\"deltaX\":" << deltaX << ",\"deltaY\":" << deltaY
        << ",\"cursorRestored\":" << (cursorRestored ? "true" : "false")
        << ",\"controlEpoch\":" << gControlEpoch.load() << "}";
    return oss.str();
  }

  if (cmd == "type-b64" && args.size() == 2) {
    if (IsTargetWindowUipiBlocked(GetForegroundWindow())) {
      return MakeErrorJson("uipi_elevated_target",
                           "Foreground window is elevated (High Integrity); Windows UIPI blocks keyboard input.");
    }
    std::string utf8;
    if (!DecodeBase64(args[1], &utf8)) {
      return MakeErrorJson("invalid_arguments", "invalid base64 payload");
    }
    int wideLen = MultiByteToWideChar(CP_UTF8, 0, utf8.data(), static_cast<int>(utf8.size()), nullptr, 0);
    std::wstring wide(static_cast<size_t>(std::max(0, wideLen)), L'\0');
    if (wideLen > 0) {
      MultiByteToWideChar(CP_UTF8, 0, utf8.data(), static_cast<int>(utf8.size()), wide.data(), wideLen);
    }

    constexpr size_t kBatchSize = 4;
    size_t idx = 0;
    size_t batchIndex = 0;
    while (idx < wide.size()) {
      if (IsInjectionAborted(myEpoch)) return MakeAbortJson(myEpoch, EmergencyReleaseLedgerLocked());
      if (!IsInputDesktopAccessible()) {
        return MakeErrorJson("input_desktop_unavailable", "Windows input desktop became locked during typing.");
      }
      if (IsTargetWindowUipiBlocked(GetForegroundWindow())) {
        return MakeErrorJson("uipi_elevated_target", "Foreground window became elevated during typing.");
      }
      std::vector<INPUT> batch;
      size_t count = 0;
      auto pushUnicodeChar = [&](wchar_t c) {
        INPUT down{};
        down.type = INPUT_KEYBOARD;
        down.ki.wScan = static_cast<WORD>(c);
        down.ki.dwFlags = KEYEVENTF_UNICODE;
        INPUT up{};
        up.type = INPUT_KEYBOARD;
        up.ki.wScan = static_cast<WORD>(c);
        up.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
        batch.push_back(down);
        batch.push_back(up);
      };

      while (idx < wide.size() && count < kBatchSize) {
        wchar_t ch = wide[idx++];
        if (ch == L'\r') {
          if (idx < wide.size() && wide[idx] == L'\n') idx++;
          AppendVk(batch, VK_RETURN, false);
          AppendVk(batch, VK_RETURN, true);
          count++;
          continue;
        }
        if (ch == L'\n') {
          AppendVk(batch, VK_RETURN, false);
          AppendVk(batch, VK_RETURN, true);
          count++;
          continue;
        }
        if (ch == L'\t') {
          AppendVk(batch, VK_TAB, false);
          AppendVk(batch, VK_TAB, true);
          count++;
          continue;
        }
        pushUnicodeChar(ch);
        count++;
        // Keep UTF-16 surrogate pairs intact in the same SendInput batch
        if (ch >= 0xD800 && ch <= 0xDBFF && idx < wide.size() && wide[idx] >= 0xDC00 && wide[idx] <= 0xDFFF) {
          pushUnicodeChar(wide[idx++]);
        }
      }
      const EchoMode batchEcho = (batchIndex == 0 || (batchIndex % 8) == 0) ? EchoMode::Keyboard : EchoMode::None;
      if (!SendInputsChecked(batch, batchEcho)) {
        auto rep = EmergencyReleaseLedgerLocked();
        if (gFaultListenerLost.load(std::memory_order_acquire)) return MakeAbortJson(myEpoch, rep);
        return MakeErrorJson("send_input_failed", "SendInput text failed (possible UIPI block).");
      }
      batchIndex++;
      if (idx < wide.size() && !SleepInterruptibleMs(4, myEpoch)) {
        return MakeAbortJson(myEpoch, EmergencyReleaseLedgerLocked());
      }
    }

    if (IsInjectionAborted(myEpoch)) return MakeAbortJson(myEpoch, EmergencyReleaseLedgerLocked());
    return "{\"ok\":true,\"codeUnits\":" + std::to_string(wide.size()) +
           ",\"controlEpoch\":" + std::to_string(gControlEpoch.load()) + "}";
  }

  if (cmd == "press" && args.size() >= 2) {
    if (IsTargetWindowUipiBlocked(GetForegroundWindow())) {
      return MakeErrorJson("uipi_elevated_target",
                           "Foreground window is elevated (High Integrity); Windows UIPI blocks keyboard input.");
    }
    int vkInt = 0;
    uint32_t modMask = 0u;
    if (!ParseStrictInt(args[1], &vkInt) || vkInt <= 0 || vkInt > 255 ||
        (args.size() >= 3 && !ParseStrictUInt32(args[2], &modMask))) {
      return MakeErrorJson("invalid_arguments", "vkCode must be an integer in [1, 255] and modifierMask an unsigned integer");
    }
    WORD vk = static_cast<WORD>(vkInt);

    if (modMask != 0) {
      if (!SendModifiersDownTracked(modMask, EchoMode::Keyboard)) {
        auto rep = EmergencyReleaseLedgerLocked();
        if (gFaultListenerLost.load(std::memory_order_acquire)) return MakeAbortJson(myEpoch, rep);
        return MakeErrorJson("send_input_failed", "SendInput modifier down failed.",
                             "\"releasedInputs\":" + MakeStringArrayJson(rep.released));
      }
      if (!SleepInterruptibleMs(6, myEpoch)) return MakeAbortJson(myEpoch, EmergencyReleaseLedgerLocked());
    }

    {
      std::vector<INPUT> keyDown;
      AppendVk(keyDown, vk, false);
      gLedger.vkCodes.push_back(vk);
      const SendInputsOutcome keyOut = SendInputsCheckedEx(keyDown, modMask == 0 ? EchoMode::Keyboard : EchoMode::None);
      if (!keyOut.ok) {
        if (keyOut.sent == 0 && !gLedger.vkCodes.empty() && gLedger.vkCodes.back() == vk) {
          gLedger.vkCodes.pop_back();
        }
        auto rep = EmergencyReleaseLedgerLocked();
        if (gFaultListenerLost.load(std::memory_order_acquire)) return MakeAbortJson(myEpoch, rep);
        return MakeErrorJson("send_input_failed", "SendInput key down failed.",
                             "\"releasedInputs\":" + MakeStringArrayJson(rep.released));
      }
    }
    bool okWait = SleepInterruptibleMs(10, myEpoch);
    {
      std::vector<INPUT> keyUp;
      AppendVk(keyUp, vk, true);
      if (SendInputsChecked(keyUp, EchoMode::None)) {
        auto it = std::find(gLedger.vkCodes.rbegin(), gLedger.vkCodes.rend(), vk);
        if (it != gLedger.vkCodes.rend()) gLedger.vkCodes.erase(std::next(it).base());
      } else {
        auto rep = EmergencyReleaseLedgerLocked();
        return MakeErrorJson("release_failed", "SendInput key up failed; key may still be held.",
                             "\"releasedInputs\":" + MakeStringArrayJson(rep.released) +
                                 ",\"releaseIncomplete\":" + (rep.incomplete ? "true" : "false"));
      }
    }

    if (modMask != 0) {
      if (okWait) SleepInterruptibleMs(6, myEpoch);
      if (!SendModifiersUpTracked(modMask)) {
        auto rep = EmergencyReleaseLedgerLocked();
        return MakeErrorJson("release_failed", "SendInput modifier up failed; modifier may still be held.",
                             "\"releasedInputs\":" + MakeStringArrayJson(rep.released) +
                                 ",\"releaseIncomplete\":" + (rep.incomplete ? "true" : "false"));
      }
    }

    if (!okWait || IsInjectionAborted(myEpoch)) return MakeAbortJson(myEpoch, EmergencyReleaseLedgerLocked());
    return "{\"ok\":true,\"keyCode\":" + std::to_string(vkInt) +
           ",\"controlEpoch\":" + std::to_string(gControlEpoch.load()) + "}";
  }

  return MakeErrorJson("invalid_arguments", "unsupported command or argument count");
}

struct DaemonTask {
  std::string reqId;
  std::vector<std::string> args;
  uint64_t expectedCancelSeq = 0;
  uint64_t enqueueEpoch = 0;
  int64_t enqueueMs = 0;
};

int RunDaemonMode() {
  gDaemonMode.store(true, std::memory_order_release);

  // Initialize physical mouse baseline from current cursor (never NaN!)
  POINT initPt{0, 0};
  if (GetCursorPos(&initPt)) {
    gLastPhysMouseX.store(static_cast<double>(initPt.x), std::memory_order_relaxed);
    gLastPhysMouseY.store(static_cast<double>(initPt.y), std::memory_order_relaxed);
  }

  HANDLE wakeEvent = CreateEventW(nullptr, FALSE, FALSE, nullptr);
  gSignalWakeEvent.store(wakeEvent, std::memory_order_release);

  std::atomic<bool> monitorInitDone{false};
  std::thread monitorThread([&]() {
    gMonitorThreadId.store(GetCurrentThreadId(), std::memory_order_release);

    WNDCLASSEXW wc{};
    wc.cbSize = sizeof(wc);
    wc.lpfnWndProc = RawInputWndProc;
    wc.hInstance = GetModuleHandleW(nullptr);
    wc.lpszClassName = L"FlopsComputerUseRawInputSink";
    RegisterClassExW(&wc);

    HWND rawHwnd = CreateWindowExW(
        0, wc.lpszClassName, L"", 0, 0, 0, 0, 0, HWND_MESSAGE, nullptr, wc.hInstance, nullptr);
    bool rawOk = false;
    if (rawHwnd) {
      RAWINPUTDEVICE rids[2]{};
      rids[0].usUsagePage = 0x01;
      rids[0].usUsage = 0x02;  // Generic mouse
      rids[0].dwFlags = RIDEV_INPUTSINK;
      rids[0].hwndTarget = rawHwnd;
      rids[1].usUsagePage = 0x01;
      rids[1].usUsage = 0x06;  // Generic keyboard
      rids[1].dwFlags = RIDEV_INPUTSINK;
      rids[1].hwndTarget = rawHwnd;
      rawOk = (RegisterRawInputDevices(rids, 2, sizeof(RAWINPUTDEVICE)) == TRUE);
    }

    // Thread-level timer does NOT depend on rawHwnd so heartbeat never stalls even if CreateWindowExW fails
    UINT_PTR threadTimerId = SetTimer(nullptr, 0, 500, nullptr);

    HHOOK mouseHook = SetWindowsHookExW(WH_MOUSE_LL, LowLevelMouseProc, nullptr, 0);
    HHOOK keyHook = SetWindowsHookExW(WH_KEYBOARD_LL, LowLevelKeyboardProc, nullptr, 0);
    const bool hooksOk = (mouseHook != nullptr && keyHook != nullptr);

    gRawInputInstalled.store(rawOk, std::memory_order_release);
    gHooksInstalled.store(hooksOk, std::memory_order_release);
    gFaultListenerLost.store(!hooksOk, std::memory_order_release);
    gMonitorLifecycleSeq.fetch_add(1, std::memory_order_acq_rel);
    gMonitorHeartbeatMs.store(NowMs(), std::memory_order_release);
    gMonitorRunning.store(hooksOk, std::memory_order_release);
    monitorInitDone.store(true, std::memory_order_release);

    if (hooksOk) {
      MSG msg{};
      while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
        if (msg.message == WM_TIMER) {
          gMonitorHeartbeatMs.store(NowMs(), std::memory_order_release);
        }
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
      }
    }

    if (mouseHook) UnhookWindowsHookEx(mouseHook);
    if (keyHook) UnhookWindowsHookEx(keyHook);
    if (threadTimerId != 0) KillTimer(nullptr, threadTimerId);
    if (rawHwnd) {
      DestroyWindow(rawHwnd);
    }
    gMonitorLifecycleSeq.fetch_add(1, std::memory_order_acq_rel);
    gActiveWatchGen.store(0, std::memory_order_release);
    gNextTakeoverGen.fetch_add(1, std::memory_order_acq_rel);
    gHooksInstalled.store(false, std::memory_order_release);
    gMonitorRunning.store(false, std::memory_order_release);
  });

  const int64_t waitStart = NowMs();
  while (!monitorInitDone.load(std::memory_order_acquire) && (NowMs() - waitStart) < 2000) {
    Sleep(5);
  }

  // Announce daemon readiness with exact listener health (fail-closed if !hooksOk)
  EmitJsonLine("{\"event\":\"ready\",\"status\":" + BuildStatusJson() + "}");

  std::atomic<bool> shuttingDown{false};
  std::thread eventThread([&]() {
    uint64_t lastReportedPreempt = 0;
    bool lastReportedFault = false;
    while (!shuttingDown.load(std::memory_order_acquire)) {
      if (gRawRingTail.load(std::memory_order_acquire) != gRawRingHead.load(std::memory_order_relaxed)) {
        TakeoverSignalStore* store = GetTakeoverSignalStore();
        std::lock_guard<std::mutex> rlk(store->resolveMu);
        DrainRawTakeoverSignalsLocked(store);
      }
      const uint64_t seq = gPreemptSeq.load(std::memory_order_acquire);
      if (seq != lastReportedPreempt) {
        lastReportedPreempt = seq;
        const int64_t now = NowMs();
        const int64_t until = gPreemptedUntilMs.load(std::memory_order_acquire);
        const uint64_t wg = gActiveWatchGen.load(std::memory_order_acquire);
        const uint64_t prod = gProducerState.load(std::memory_order_acquire);
        const uint64_t sigSeq = (wg != 0 && UnpackGen(prod) == wg) ? UnpackSeq(prod) : 0;
        std::ostringstream oss;
        oss << "{\"event\":\"user_preempted\""
            << ",\"controlEpoch\":" << gControlEpoch.load(std::memory_order_acquire)
            << ",\"preemptKind\":\"" << PreemptKindToString(gLastPreemptKind.load(std::memory_order_acquire)) << "\""
            << ",\"retryAfterMs\":" << (until > now ? (until - now) : 0)
            << ",\"monitorGen\":" << wg
            << ",\"signalSeq\":" << sigSeq << "}";
        EmitJsonLine(oss.str());
      }
      const bool faulted = gFaultListenerLost.load(std::memory_order_acquire);
      if (faulted && !lastReportedFault) {
        lastReportedFault = true;
        EmitJsonLine("{\"event\":\"listener_fault\",\"errorCode\":\"input_listener_unavailable\"}");
      } else if (!faulted) {
        lastReportedFault = false;
      }
      if (wakeEvent != nullptr) {
        WaitForSingleObject(wakeEvent, 15);
      } else {
        Sleep(15);
      }
    }
  });

  std::mutex queueMutex;
  std::condition_variable queueCv;
  std::deque<DaemonTask> queue;

  std::thread workerThread([&]() {
    while (true) {
      DaemonTask task;
      {
        std::unique_lock<std::mutex> lk(queueMutex);
        queueCv.wait(lk, [&]() { return shuttingDown.load() || !queue.empty(); });
        if (shuttingDown.load() && queue.empty()) break;
        task = std::move(queue.front());
        queue.pop_front();
      }
      std::string body;
      try {
        body = ExecuteCommandArgs(task.args, task.expectedCancelSeq, true, task.enqueueEpoch, task.enqueueMs);
      } catch (const std::exception& ex) {
        body = MakeErrorJson("helper_exception", ex.what());
      } catch (...) {
        body = MakeErrorJson("helper_exception", "Unknown exception in Windows helper daemon");
      }
      EmitJsonLine("{\"id\":\"" + JsonEscape(task.reqId) + "\",\"result\":" + body + "}");
    }
  });

  std::string line;
  while (std::getline(std::cin, line)) {
    if (!line.empty() && line.back() == '\r') line.pop_back();
    if (line.empty()) continue;

    std::vector<std::string> parts;
    size_t start = 0;
    while (start <= line.size()) {
      size_t tab = line.find('\t', start);
      if (tab == std::string::npos) {
        parts.push_back(line.substr(start));
        break;
      }
      parts.push_back(line.substr(start, tab - start));
      start = tab + 1;
    }
    if (parts.size() < 2) continue;

    std::string reqId = parts[0];
    std::vector<std::string> cmdArgs(parts.begin() + 1, parts.end());
    const std::string& cmd = cmdArgs[0];

    if (cmd == "shutdown") {
      // Cancel & release held inputs before acknowledging shutdown
      {
        std::lock_guard<std::mutex> plk(gUiaPhaseMutex);
        gCancelSeq.fetch_add(1, std::memory_order_acq_rel);
        gCancelRequested.store(true, std::memory_order_release);
        SignalUiaCancelLocked();
      }
      SignalAllScopedUiaCancel();
      EmitJsonLine("{\"id\":\"" + JsonEscape(reqId) + "\",\"result\":{\"ok\":true}}");
      break;
    }

    if (cmd == "pointer-window") {
      EmitJsonLine("{\"id\":\"" + JsonEscape(reqId) + "\",\"result\":" + QueryPointerTargetWindowJson() + "}");
      continue;
    }

    if (cmd == "hit-test-point") {
      EmitJsonLine("{\"id\":\"" + JsonEscape(reqId) + "\",\"result\":" + HandleHitTestPointCommand(cmdArgs) + "}");
      continue;
    }

    if (cmd == "set-overlay-hwnds") {
      EmitJsonLine("{\"id\":\"" + JsonEscape(reqId) + "\",\"result\":" + HandleSetOverlayHwndsCommand(cmdArgs) + "}");
      continue;
    }

    if (cmd == "set-scoped-watch") {
      EmitJsonLine("{\"id\":\"" + JsonEscape(reqId) + "\",\"result\":" + HandleSetScopedWatchCommand(cmdArgs) + "}");
      continue;
    }

    if (cmd == "drain-takeover-signals") {
      EmitJsonLine("{\"id\":\"" + JsonEscape(reqId) + "\",\"result\":" + HandleDrainTakeoverSignalsCommand(cmdArgs) + "}");
      continue;
    }

    if (cmd == "cancel-scoped-op" && cmdArgs.size() == 2) {
      const std::string& opId = cmdArgs[1];
      bool matched = false;
      bool abortedBeforeDispatch = false;
      ScopedUiaRegistry* reg = GetScopedUiaRegistry();
      {
        std::lock_guard<std::mutex> slk(reg->mu);
        RememberCancelledScopedUiaOpLocked(reg, opId);
        auto it = reg->states.find(opId);
        if (it != reg->states.end() && it->second) {
          matched = true;
          it->second->cancelRequested.store(true, std::memory_order_release);
          it->second->timedOut.store(true, std::memory_order_release);
          int expected = static_cast<int>(UiaDispatchPhase::PreDispatch);
          abortedBeforeDispatch = it->second->phase.compare_exchange_strong(
              expected, static_cast<int>(UiaDispatchPhase::AbortedBeforeDispatch), std::memory_order_acq_rel);
        }
      }
      EmitJsonLine("{\"id\":\"" + JsonEscape(reqId) + "\",\"result\":{\"ok\":true,\"matched\":" +
                   (matched ? "true" : "false") + ",\"abortedBeforeDispatch\":" +
                   (abortedBeforeDispatch ? "true" : "false") + "}}");
      continue;
    }

    if (cmd == "set-scoped-checkbox-b64" && cmdArgs.size() == 2) {
      const uint64_t emSeq = GetScopedUiaRegistry()->globalEmergencySeq.load(std::memory_order_acquire);
      const uint64_t ep = gControlEpoch.load(std::memory_order_acquire);
      const int64_t ts = NowMs();
      LaunchScopedSetCheckboxAsync(reqId, cmdArgs[1], emSeq, ep, ts);
      continue;
    }

    if (cmd == "cancel" || cmd == "emergency-release" || cmd == "status" || cmd == "foreground") {
      if (cmd == "cancel" || cmd == "emergency-release") {
        SignalAllScopedUiaCancel();
        std::deque<DaemonTask> dropped;
        {
          std::lock_guard<std::mutex> lk(queueMutex);
          dropped.swap(queue);
        }
        for (const auto& d : dropped) {
          const std::string extra = (!d.args.empty() && d.args[0] == "set-checkbox-b64")
              ? "\"dispatched\":false,\"sideEffectPossible\":false,\"retrySafe\":true,\"outcomeState\":\"rejected_before_dispatch\""
              : "";
          EmitJsonLine("{\"id\":\"" + JsonEscape(d.reqId) + "\",\"result\":" +
                       MakeErrorJson("cancelled", "Queued desktop control command cancelled.", extra) + "}");
        }
      }
      std::string body = ExecuteCommandArgs(cmdArgs);
      EmitJsonLine("{\"id\":\"" + JsonEscape(reqId) + "\",\"result\":" + body + "}");
      continue;
    }

    const uint64_t cancelSeqAtEnqueue = gCancelSeq.load(std::memory_order_acquire);
    const uint64_t epochAtEnqueue = gControlEpoch.load(std::memory_order_acquire);
    const int64_t enqueueMs = NowMs();
    {
      std::lock_guard<std::mutex> lk(queueMutex);
      queue.push_back(DaemonTask{std::move(reqId), std::move(cmdArgs), cancelSeqAtEnqueue, epochAtEnqueue, enqueueMs});
    }
    queueCv.notify_one();
  }

  shuttingDown.store(true, std::memory_order_release);
  gActiveWatchGen.store(0, std::memory_order_release);
  gNextTakeoverGen.fetch_add(1, std::memory_order_acq_rel);
  {
    std::lock_guard<std::mutex> plk(gUiaPhaseMutex);
    gCancelSeq.fetch_add(1, std::memory_order_acq_rel);
    gCancelRequested.store(true, std::memory_order_release);
    SignalUiaCancelLocked();
  }
  SignalAllScopedUiaCancel();
  queueCv.notify_all();
  if (workerThread.joinable()) workerThread.join();
  {
    std::lock_guard<std::mutex> lk(gInjectMutex);
    EmergencyReleaseLedgerLocked();
  }
  if (eventThread.joinable()) {
    if (wakeEvent != nullptr) SetEvent(wakeEvent);
    eventThread.join();
  }
  const DWORD monTid = gMonitorThreadId.load(std::memory_order_acquire);
  if (monTid != 0) PostThreadMessageW(monTid, WM_QUIT, 0, 0);
  if (monitorThread.joinable()) monitorThread.join();
  gSignalWakeEvent.store(nullptr, std::memory_order_release);
  if (wakeEvent != nullptr) {
    CloseHandle(wakeEvent);
    wakeEvent = nullptr;
  }
  // Bounded wait for concurrent scoped UIA workers to drain cleanly; if a hung COM worker
  // still has not returned after 400ms, exit via ExitProcess(0) so static destructors never UAF under it.
  {
    ScopedUiaRegistry* reg = GetScopedUiaRegistry();
    std::unique_lock<std::mutex> slk(reg->mu);
    const bool allDrained = reg->doneCv.wait_for(slk, std::chrono::milliseconds(400), [&]() {
      return reg->activeWorkers <= 0;
    });
    if (!allDrained) {
      slk.unlock();
      ExitProcess(0);
    }
  }
  return 0;
}

}  // namespace

int wmain(int argc, wchar_t** argv) {
  EnablePerMonitorDpiAwareness();

  if (argc < 2) {
    EmitJsonLine(MakeErrorJson("invalid_arguments", "missing command"));
    return 1;
  }

  std::vector<std::string> args;
  args.reserve(static_cast<size_t>(argc - 1));
  for (int i = 1; i < argc; ++i) {
    args.push_back(WideToUtf8(std::wstring(argv[i])));
  }

  if (args[0] == "--daemon") {
    return RunDaemonMode();
  }

  try {
    const std::string res = ExecuteCommandArgs(args);
    EmitJsonLine(res);
    return res.find("\"ok\":true") != std::string::npos ? 0 : 1;
  } catch (const std::exception& ex) {
    EmitJsonLine(MakeErrorJson("helper_exception", ex.what()));
    return 1;
  } catch (...) {
    EmitJsonLine(MakeErrorJson("helper_exception", "Unknown exception in Windows helper"));
    return 1;
  }
}
