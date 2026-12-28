#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <iomanip>
#include <iostream>
#include <limits>
#include <mutex>
#include <random>
#include <sstream>
#include <string>
#include <thread>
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
constexpr double kOwnInjectDriftIgnorePx = 8.0;
constexpr int64_t kOwnInjectDriftWindowMs = 25;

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

std::mutex gStdoutMutex;
std::mutex gInjectMutex;

std::atomic<bool> gDaemonMode{false};
std::atomic<bool> gMonitorRunning{false};
std::atomic<bool> gHooksInstalled{false};
std::atomic<bool> gRawInputInstalled{false};
std::atomic<bool> gFaultListenerLost{false};
std::atomic<int64_t> gMonitorHeartbeatMs{0};
std::atomic<DWORD> gMonitorThreadId{0};

std::atomic<uint64_t> gControlEpoch{1};
std::atomic<bool> gCancelRequested{false};
std::atomic<int64_t> gPreemptedUntilMs{0};
std::atomic<int64_t> gLastPreemptWallMs{0};
std::atomic<int32_t> gLastPreemptKind{0};  // 0=none,1=mouse_move,2=mouse_button,3=scroll,4=keyboard
std::atomic<uint64_t> gPreemptSeq{0};
std::atomic<uint64_t> gOwnEchoCount{0};
std::atomic<int64_t> gLastOwnEchoMs{0};

std::atomic<double> gLastInjectedX{0.0};
std::atomic<double> gLastInjectedY{0.0};
std::atomic<int64_t> gLastInjectedAtMs{0};
std::atomic<double> gLastPhysMouseX{std::numeric_limits<double>::quiet_NaN()};
std::atomic<double> gLastPhysMouseY{std::numeric_limits<double>::quiet_NaN()};

struct HeldLedger {
  uint32_t mouseButtonsMask = 0;
  double lastMouseX = 0.0;
  double lastMouseY = 0.0;
  uint32_t modifiersMask = 0;
  std::vector<WORD> vkCodes;
};

HeldLedger gLedger;

const char* PreemptKindToString(int32_t kind) {
  switch (kind) {
    case 1: return "mouse_move";
    case 2: return "mouse_button";
    case 3: return "mouse_scroll";
    case 4: return "keyboard";
    default: return "none";
  }
}

std::string WideToUtf8(const std::wstring& w) {
  if (w.empty()) return "";
  int len = WideCharToMultiByte(CP_UTF8, 0, w.data(), static_cast<int>(w.size()), nullptr, 0, nullptr, nullptr);
  if (len <= 0) return "";
  std::string out(static_cast<size_t>(len), '\0');
  WideCharToMultiByte(CP_UTF8, 0, w.data(), static_cast<int>(w.size()), out.data(), len, nullptr, nullptr);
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
          snprintf(buf, sizeof(buf), "\\u%04x", c);
          out += buf;
        } else {
          out.push_back(static_cast<char>(c));
        }
    }
  }
  return out;
}

std::string MakeStringArrayJson(const std::vector<std::string>& items) {
  std::string out = "[";
  for (size_t i = 0; i < items.size(); ++i) {
    if (i > 0) out += ",";
    out += "\"" + JsonEscape(items[i]) + "\"";
  }
  out += "]";
  return out;
}

void EmitJsonLine(const std::string& line) {
  std::lock_guard<std::mutex> lk(gStdoutMutex);
  std::cout << line << "\n" << std::flush;
}

void EnablePerMonitorDpiAwareness() {
  HMODULE user32 = GetModuleHandleW(L"user32.dll");
  if (!user32) return;
  using SetDpiCtxFn = BOOL(WINAPI*)(DPI_AWARENESS_CONTEXT);
  auto fn = reinterpret_cast<SetDpiCtxFn>(
      GetProcAddress(user32, "SetProcessDpiAwarenessContext"));
  if (fn) {
    fn(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
  }
}

bool IsProcessElevated() {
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

bool IsWindowProcessElevated(HWND hwnd) {
  if (!hwnd) return false;
  HWND root = GetAncestor(hwnd, GA_ROOT);
  HWND target = root ? root : hwnd;
  DWORD pid = 0;
  GetWindowThreadProcessId(target, &pid);
  if (pid == 0 || pid == GetCurrentProcessId()) {
    return false;
  }
  HANDLE proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!proc) {
    return GetLastError() == ERROR_ACCESS_DENIED;
  }
  HANDLE token = nullptr;
  if (!OpenProcessToken(proc, TOKEN_QUERY, &token)) {
    DWORD err = GetLastError();
    CloseHandle(proc);
    return err == ERROR_ACCESS_DENIED;
  }
  TOKEN_ELEVATION elevation{};
  DWORD size = 0;
  BOOL ok = GetTokenInformation(token, TokenElevation, &elevation, sizeof(elevation), &size);
  CloseHandle(token);
  CloseHandle(proc);
  return ok && elevation.TokenIsElevated != 0;
}

bool IsTargetWindowUipiBlocked(HWND hwnd) {
  if (IsProcessElevated()) return false;
  return IsWindowProcessElevated(hwnd);
}

bool IsPointUipiBlocked(double physX, double physY) {
  if (IsProcessElevated()) return false;
  POINT pt{static_cast<LONG>(std::llround(physX)), static_cast<LONG>(std::llround(physY))};
  HWND hwnd = WindowFromPoint(pt);
  return IsWindowProcessElevated(hwnd);
}

struct ForegroundWindowInfo {
  bool valid = false;
  DWORD pid = 0;
  std::string appName;
  std::string title;
  int64_t windowId = 0;
};

ForegroundWindowInfo QueryForegroundWindow() {
  ForegroundWindowInfo info;
  HWND hwnd = GetForegroundWindow();
  if (!hwnd) return info;
  info.valid = true;
  info.windowId = static_cast<int64_t>(reinterpret_cast<uintptr_t>(hwnd));
  GetWindowThreadProcessId(hwnd, &info.pid);

  wchar_t titleBuf[512];
  int tLen = GetWindowTextW(hwnd, titleBuf, 512);
  if (tLen > 0) {
    info.title = WideToUtf8(std::wstring(titleBuf, static_cast<size_t>(tLen)));
  }

  if (info.pid > 0) {
    HANDLE proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, info.pid);
    if (proc) {
      wchar_t pathBuf[1024];
      DWORD pLen = 1024;
      if (QueryFullProcessImageNameW(proc, 0, pathBuf, &pLen) && pLen > 0) {
        std::wstring full(pathBuf, static_cast<size_t>(pLen));
        size_t slash = full.find_last_of(L"\\/");
        std::wstring base = (slash != std::wstring::npos) ? full.substr(slash + 1) : full;
        info.appName = WideToUtf8(base);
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
      << ",\"title\":\"" << JsonEscape(fg.title) << "\""
      << ",\"window_id\":" << fg.windowId << "}";
  return oss.str();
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

bool SendInputsChecked(std::vector<INPUT>& inputs, bool verifyEcho = false) {
  if (inputs.empty()) return true;
  for (auto& in : inputs) {
    if (in.type == INPUT_MOUSE) {
      in.mi.dwExtraInfo = gEventMagic;
    } else if (in.type == INPUT_KEYBOARD) {
      in.ki.dwExtraInfo = gEventMagic;
    }
  }
  const uint64_t echoBefore = gOwnEchoCount.load(std::memory_order_acquire);
  UINT sent = SendInput(static_cast<UINT>(inputs.size()), inputs.data(), sizeof(INPUT));
  if (sent != inputs.size()) {
    return false;
  }

  // In daemon mode, verify our WH_MOUSE_LL / WH_KEYBOARD_LL hook echoed our dwExtraInfo
  // to detect Windows 7+ silent LowLevelHooksTimeout unhooking.
  if (verifyEcho && gDaemonMode.load(std::memory_order_acquire) && gHooksInstalled.load(std::memory_order_acquire)) {
    const int64_t start = NowMs();
    while (gOwnEchoCount.load(std::memory_order_acquire) == echoBefore && (NowMs() - start) < kOwnEchoTimeoutMs) {
      Sleep(2);
    }
    if (gOwnEchoCount.load(std::memory_order_acquire) == echoBefore && IsInputDesktopAccessible()) {
      gFaultListenerLost.store(true, std::memory_order_release);
      gControlEpoch.fetch_add(1, std::memory_order_acq_rel);
      gCancelRequested.store(true, std::memory_order_release);
      return false;
    }
  }
  return true;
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

void AppendModifiersTracked(std::vector<INPUT>& inputs, uint32_t mask, bool up) {
  std::vector<std::pair<uint32_t, WORD>> entries;
  if (mask & kModWin) entries.push_back({kModWin, VK_LWIN});
  if (mask & kModCtrl) entries.push_back({kModCtrl, VK_CONTROL});
  if (mask & kModAlt) entries.push_back({kModAlt, VK_MENU});
  if (mask & kModShift) entries.push_back({kModShift, VK_SHIFT});
  if (!up) {
    for (const auto& e : entries) {
      gLedger.modifiersMask |= e.first;
      AppendVk(inputs, e.second, false);
    }
  } else {
    for (auto it = entries.rbegin(); it != entries.rend(); ++it) {
      AppendVk(inputs, it->second, true);
      gLedger.modifiersMask &= ~it->first;
    }
  }
}

std::vector<std::string> EmergencyReleaseLedgerLocked() {
  std::vector<std::string> released;
  if (gLedger.vkCodes.empty() && gLedger.mouseButtonsMask == 0 && gLedger.modifiersMask == 0) {
    return released;
  }

  std::vector<INPUT> inputs;
  for (auto it = gLedger.vkCodes.rbegin(); it != gLedger.vkCodes.rend(); ++it) {
    AppendVk(inputs, *it, true);
    released.push_back("key:" + std::to_string(static_cast<int>(*it)));
  }
  gLedger.vkCodes.clear();

  const struct { uint32_t bit; DWORD upFlag; const char* name; } kBtns[] = {
      {kBtnLeft, MOUSEEVENTF_LEFTUP, "mouse:left"},
      {kBtnRight, MOUSEEVENTF_RIGHTUP, "mouse:right"},
      {kBtnMiddle, MOUSEEVENTF_MIDDLEUP, "mouse:middle"},
  };
  for (const auto& b : kBtns) {
    if (gLedger.mouseButtonsMask & b.bit) {
      INPUT u{};
      u.type = INPUT_MOUSE;
      u.mi.dwFlags = b.upFlag;
      u.mi.dwExtraInfo = gEventMagic;
      inputs.push_back(u);
      released.push_back(b.name);
      gLedger.mouseButtonsMask &= ~b.bit;
    }
  }

  if (gLedger.modifiersMask != 0) {
    const uint32_t mods = gLedger.modifiersMask;
    AppendModifiersTracked(inputs, mods, true);
    if (mods & kModShift) released.push_back("modifier:shift");
    if (mods & kModAlt) released.push_back("modifier:alt");
    if (mods & kModCtrl) released.push_back("modifier:ctrl");
    if (mods & kModWin) released.push_back("modifier:cmd");
  }

  SendInputsChecked(inputs, false);
  return released;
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
      gOwnEchoCount.fetch_add(1, std::memory_order_relaxed);
      return CallNextHookEx(nullptr, nCode, wParam, lParam);
    }

    if (wParam == WM_LBUTTONDOWN || wParam == WM_RBUTTONDOWN || wParam == WM_MBUTTONDOWN || wParam == WM_XBUTTONDOWN) {
      RecordUserPreemption(2, kMousePreemptCooldownMs);
    } else if (wParam == WM_MOUSEWHEEL || wParam == WM_MOUSEHWHEEL) {
      RecordUserPreemption(3, kMousePreemptCooldownMs);
    } else if (wParam == WM_MOUSEMOVE) {
      const double px = static_cast<double>(ms->pt.x);
      const double py = static_cast<double>(ms->pt.y);
      const int64_t now = NowMs();
      const int64_t injAt = gLastInjectedAtMs.load(std::memory_order_acquire);
      const double injX = gLastInjectedX.load(std::memory_order_relaxed);
      const double injY = gLastInjectedY.load(std::memory_order_relaxed);

      if ((now - injAt) <= kOwnInjectDriftWindowMs &&
          std::hypot(px - injX, py - injY) < kOwnInjectDriftIgnorePx) {
        gLastPhysMouseX.store(px, std::memory_order_relaxed);
        gLastPhysMouseY.store(py, std::memory_order_relaxed);
        return CallNextHookEx(nullptr, nCode, wParam, lParam);
      }

      const double prevX = gLastPhysMouseX.load(std::memory_order_relaxed);
      const double prevY = gLastPhysMouseY.load(std::memory_order_relaxed);
      gLastPhysMouseX.store(px, std::memory_order_relaxed);
      gLastPhysMouseY.store(py, std::memory_order_relaxed);

      if (std::isfinite(prevX) && std::isfinite(prevY)) {
        if (std::hypot(px - prevX, py - prevY) >= kMouseMovePreemptThresholdPx) {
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
      gOwnEchoCount.fetch_add(1, std::memory_order_relaxed);
      return CallNextHookEx(nullptr, nCode, wParam, lParam);
    }
    if (wParam == WM_KEYDOWN || wParam == WM_SYSKEYDOWN || wParam == WM_KEYUP || wParam == WM_SYSKEYUP) {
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
            RecordUserPreemption(4, kKeyPreemptCooldownMs);
          }
        } else if (raw->header.dwType == RIM_TYPEMOUSE) {
          const auto& m = raw->data.mouse;
          if (m.usButtonFlags & (RI_MOUSE_LEFT_BUTTON_DOWN | RI_MOUSE_RIGHT_BUTTON_DOWN | RI_MOUSE_MIDDLE_BUTTON_DOWN)) {
            RecordUserPreemption(2, kMousePreemptCooldownMs);
          } else if (m.usButtonFlags & (RI_MOUSE_WHEEL | RI_MOUSE_HWHEEL)) {
            RecordUserPreemption(3, kMousePreemptCooldownMs);
          } else if (std::hypot(static_cast<double>(m.lLastX), static_cast<double>(m.lLastY)) >= kMouseMovePreemptThresholdPx) {
            RecordUserPreemption(1, kMousePreemptCooldownMs);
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

std::string MakeAbortJson(uint64_t myEpoch, const std::vector<std::string>& released) {
  const int64_t now = NowMs();
  const int64_t until = gPreemptedUntilMs.load(std::memory_order_acquire);
  const int64_t retryAfter = until > now ? (until - now) : 0;
  std::ostringstream extra;
  extra << "\"releasedInputs\":" << MakeStringArrayJson(released);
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

std::string PreflightDaemonCheck() {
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
  const int vWidth = GetSystemMetrics(SM_CXVIRTUALSCREEN);
  const int vHeight = GetSystemMetrics(SM_CYVIRTUALSCREEN);
  const bool elevated = IsProcessElevated();
  const bool desktopOk = IsInputDesktopAccessible();
  const ForegroundWindowInfo fg = desktopOk ? QueryForegroundWindow() : ForegroundWindowInfo{};
  const bool fgElevated = desktopOk ? IsWindowProcessElevated(GetForegroundWindow()) : false;

  const int64_t now = NowMs();
  const int64_t until = gPreemptedUntilMs.load(std::memory_order_acquire);
  const int64_t cooldownMs = until > now ? (until - now) : 0;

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
      << ",\"ownEchoCount\":" << gOwnEchoCount.load(std::memory_order_relaxed)
      << ",\"foregroundWindow\":" << ForegroundWindowJson(fg)
      << "}";
  return oss.str();
}

std::string ExecuteCommandArgs(const std::vector<std::string>& args) {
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
  if (cmd == "cancel") {
    gCancelRequested.store(true, std::memory_order_release);
    gControlEpoch.fetch_add(1, std::memory_order_acq_rel);
    std::vector<std::string> released;
    {
      std::unique_lock<std::mutex> lk(gInjectMutex, std::try_to_lock);
      if (lk.owns_lock()) released = EmergencyReleaseLedgerLocked();
    }
    return "{\"ok\":true,\"controlEpoch\":" + std::to_string(gControlEpoch.load(std::memory_order_acquire)) +
           ",\"releasedInputs\":" + MakeStringArrayJson(released) + "}";
  }
  if (cmd == "emergency-release") {
    gCancelRequested.store(true, std::memory_order_release);
    gControlEpoch.fetch_add(1, std::memory_order_acq_rel);
    std::vector<std::string> released;
    {
      std::lock_guard<std::mutex> lk(gInjectMutex);
      released = EmergencyReleaseLedgerLocked();
    }
    return "{\"ok\":true,\"controlEpoch\":" + std::to_string(gControlEpoch.load(std::memory_order_acquire)) +
           ",\"releasedInputs\":" + MakeStringArrayJson(released) + "}";
  }

  const std::string preflightErr = PreflightDaemonCheck();
  if (!preflightErr.empty()) {
    return preflightErr;
  }

  std::unique_lock<std::mutex> lock(gInjectMutex, std::try_to_lock);
  if (!lock.owns_lock()) {
    return MakeErrorJson("control_busy", "Another desktop control input action is currently in progress.");
  }

  const uint64_t myEpoch = gControlEpoch.load(std::memory_order_acquire);
  gCancelRequested.store(false, std::memory_order_release);

  if (cmd == "move" && args.size() == 3) {
    double x = std::stod(args[1]);
    double y = std::stod(args[2]);
    std::vector<INPUT> inputs;
    AppendMouseMove(inputs, x, y);
    if (!SendInputsChecked(inputs, true)) {
      auto released = EmergencyReleaseLedgerLocked();
      if (gFaultListenerLost.load(std::memory_order_acquire)) return MakeAbortJson(myEpoch, released);
      return MakeErrorJson("send_input_failed", "SendInput failed (target window may be elevated / UIPI blocked).");
    }
    if (IsInjectionAborted(myEpoch)) return MakeAbortJson(myEpoch, EmergencyReleaseLedgerLocked());
    std::ostringstream oss;
    oss << "{\"ok\":true,\"x\":" << x << ",\"y\":" << y << ",\"controlEpoch\":" << gControlEpoch.load() << "}";
    return oss.str();
  }

  if (cmd == "click" && args.size() >= 3) {
    double x = std::stod(args[1]);
    double y = std::stod(args[2]);
    int button = args.size() >= 4 ? std::stoi(args[3]) : 0;
    int clickCount = std::clamp(args.size() >= 5 ? std::stoi(args[4]) : 1, 1, 3);
    uint32_t modMask = args.size() >= 6 ? static_cast<uint32_t>(std::stoul(args[5])) : 0u;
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
    gLedger.lastMouseX = x;
    gLedger.lastMouseY = y;

    std::vector<INPUT> moveIn;
    AppendMouseMove(moveIn, x, y);
    if (!SendInputsChecked(moveIn, true)) {
      auto released = EmergencyReleaseLedgerLocked();
      if (gFaultListenerLost.load(std::memory_order_acquire)) return MakeAbortJson(myEpoch, released);
      return MakeErrorJson("send_input_failed", "SendInput move failed.");
    }
    if (!SleepInterruptibleMs(8, myEpoch)) return MakeAbortJson(myEpoch, EmergencyReleaseLedgerLocked());

    if (modMask != 0) {
      std::vector<INPUT> modDown;
      AppendModifiersTracked(modDown, modMask, false);
      SendInputsChecked(modDown, false);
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
      if (!SendInputsChecked(downIn, false)) {
        auto released = EmergencyReleaseLedgerLocked();
        return MakeErrorJson("send_input_failed", "SendInput click down failed (possible UIPI block).",
                             "\"releasedInputs\":" + MakeStringArrayJson(released));
      }

      bool okWait = SleepInterruptibleMs(12, myEpoch);
      std::vector<INPUT> upIn;
      INPUT u{};
      u.type = INPUT_MOUSE;
      u.mi.dwFlags = upFlag;
      upIn.push_back(u);
      SendInputsChecked(upIn, false);
      gLedger.mouseButtonsMask &= ~btnBit;

      if (!okWait || IsInjectionAborted(myEpoch)) return MakeAbortJson(myEpoch, EmergencyReleaseLedgerLocked());
      if (i + 1 < clickCount && !SleepInterruptibleMs(25, myEpoch)) {
        return MakeAbortJson(myEpoch, EmergencyReleaseLedgerLocked());
      }
    }

    if (modMask != 0) {
      SleepInterruptibleMs(6, myEpoch);
      std::vector<INPUT> modUp;
      AppendModifiersTracked(modUp, modMask, true);
      SendInputsChecked(modUp, false);
    }

    bool cursorRestored = false;
    if (restoreCursor && !IsInjectionAborted(myEpoch)) {
      std::vector<INPUT> backIn;
      AppendMouseMove(backIn, static_cast<double>(savedPt.x), static_cast<double>(savedPt.y));
      cursorRestored = SendInputsChecked(backIn, false);
    }

    if (IsInjectionAborted(myEpoch)) return MakeAbortJson(myEpoch, EmergencyReleaseLedgerLocked());
    std::ostringstream oss;
    oss << "{\"ok\":true,\"x\":" << x << ",\"y\":" << y << ",\"clickCount\":" << clickCount
        << ",\"cursorRestored\":" << (cursorRestored ? "true" : "false")
        << ",\"controlEpoch\":" << gControlEpoch.load() << "}";
    return oss.str();
  }

  if (cmd == "drag" && args.size() >= 5) {
    double fromX = std::stod(args[1]);
    double fromY = std::stod(args[2]);
    double toX = std::stod(args[3]);
    double toY = std::stod(args[4]);
    int button = args.size() >= 6 ? std::stoi(args[5]) : 0;
    int durationMs = std::clamp(args.size() >= 7 ? std::stoi(args[6]) : 400, 80, 3000);
    uint32_t modMask = args.size() >= 8 ? static_cast<uint32_t>(std::stoul(args[7])) : 0u;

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

    std::vector<INPUT> moveIn;
    AppendMouseMove(moveIn, fromX, fromY);
    if (!SendInputsChecked(moveIn, true)) {
      auto released = EmergencyReleaseLedgerLocked();
      if (gFaultListenerLost.load(std::memory_order_acquire)) return MakeAbortJson(myEpoch, released);
      return MakeErrorJson("send_input_failed", "SendInput move before drag failed.");
    }
    if (!SleepInterruptibleMs(10, myEpoch)) return MakeAbortJson(myEpoch, EmergencyReleaseLedgerLocked());

    if (modMask != 0) {
      std::vector<INPUT> modDown;
      AppendModifiersTracked(modDown, modMask, false);
      SendInputsChecked(modDown, false);
      if (!SleepInterruptibleMs(6, myEpoch)) return MakeAbortJson(myEpoch, EmergencyReleaseLedgerLocked());
    }

    gLedger.mouseButtonsMask |= btnBit;
    gLedger.lastMouseX = fromX;
    gLedger.lastMouseY = fromY;
    {
      std::vector<INPUT> downIn;
      INPUT d{};
      d.type = INPUT_MOUSE;
      d.mi.dwFlags = downFlag;
      downIn.push_back(d);
      if (!SendInputsChecked(downIn, false)) {
        auto released = EmergencyReleaseLedgerLocked();
        return MakeErrorJson("send_input_failed", "SendInput drag down failed.",
                             "\"releasedInputs\":" + MakeStringArrayJson(released));
      }
    }

    for (int i = 1; i <= steps; ++i) {
      if (!SleepInterruptibleMs(stepMs, myEpoch)) {
        return MakeAbortJson(myEpoch, EmergencyReleaseLedgerLocked());
      }
      const double t = static_cast<double>(i) / static_cast<double>(steps);
      const double ix = fromX + (toX - fromX) * t;
      const double iy = fromY + (toY - fromY) * t;
      gLedger.lastMouseX = ix;
      gLedger.lastMouseY = iy;
      std::vector<INPUT> stepIn;
      AppendMouseMove(stepIn, ix, iy);
      SendInputsChecked(stepIn, false);
    }

    {
      std::vector<INPUT> upIn;
      INPUT u{};
      u.type = INPUT_MOUSE;
      u.mi.dwFlags = upFlag;
      upIn.push_back(u);
      SendInputsChecked(upIn, false);
      gLedger.mouseButtonsMask &= ~btnBit;
    }

    if (modMask != 0) {
      SleepInterruptibleMs(6, myEpoch);
      std::vector<INPUT> modUp;
      AppendModifiersTracked(modUp, modMask, true);
      SendInputsChecked(modUp, false);
    }

    if (IsInjectionAborted(myEpoch)) return MakeAbortJson(myEpoch, EmergencyReleaseLedgerLocked());
    std::ostringstream oss;
    oss << "{\"ok\":true,\"fromX\":" << fromX << ",\"fromY\":" << fromY
        << ",\"toX\":" << toX << ",\"toY\":" << toY << ",\"steps\":" << steps
        << ",\"controlEpoch\":" << gControlEpoch.load() << "}";
    return oss.str();
  }

  if (cmd == "scroll" && args.size() >= 5) {
    double x = std::stod(args[1]);
    double y = std::stod(args[2]);
    double deltaX = std::stod(args[3]);
    double deltaY = std::stod(args[4]);
    bool restoreCursor = args.size() >= 6 && (args[5] == "1" || args[5] == "true");

    if (IsPointUipiBlocked(x, y)) {
      return MakeErrorJson("uipi_elevated_target",
                           "Target window is elevated (High Integrity); Windows UIPI blocks scroll input.");
    }

    POINT savedPt{0, 0};
    GetCursorPos(&savedPt);

    std::vector<INPUT> moveIn;
    AppendMouseMove(moveIn, x, y);
    if (!SendInputsChecked(moveIn, true)) {
      auto released = EmergencyReleaseLedgerLocked();
      if (gFaultListenerLost.load(std::memory_order_acquire)) return MakeAbortJson(myEpoch, released);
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
    if (!SendInputsChecked(scrollIn, false)) {
      return MakeErrorJson("send_input_failed", "SendInput scroll failed.");
    }

    bool cursorRestored = false;
    if (restoreCursor && !IsInjectionAborted(myEpoch)) {
      std::vector<INPUT> backIn;
      AppendMouseMove(backIn, static_cast<double>(savedPt.x), static_cast<double>(savedPt.y));
      cursorRestored = SendInputsChecked(backIn, false);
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

    // Segmented typing (4 chars/batch) so user preemption halts immediately without typing into a switched window
    constexpr size_t kBatchSize = 4;
    size_t idx = 0;
    bool firstBatch = true;
    while (idx < wide.size()) {
      if (IsInjectionAborted(myEpoch)) return MakeAbortJson(myEpoch, EmergencyReleaseLedgerLocked());
      if (IsTargetWindowUipiBlocked(GetForegroundWindow())) {
        return MakeErrorJson("uipi_elevated_target", "Foreground window became elevated during typing.");
      }
      std::vector<INPUT> batch;
      size_t count = 0;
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
        INPUT down{};
        down.type = INPUT_KEYBOARD;
        down.ki.wScan = static_cast<WORD>(ch);
        down.ki.dwFlags = KEYEVENTF_UNICODE;
        INPUT up{};
        up.type = INPUT_KEYBOARD;
        up.ki.wScan = static_cast<WORD>(ch);
        up.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
        batch.push_back(down);
        batch.push_back(up);
        count++;
      }
      if (!SendInputsChecked(batch, firstBatch)) {
        auto released = EmergencyReleaseLedgerLocked();
        if (gFaultListenerLost.load(std::memory_order_acquire)) return MakeAbortJson(myEpoch, released);
        return MakeErrorJson("send_input_failed", "SendInput text failed (possible UIPI block).");
      }
      firstBatch = false;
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
    int vkInt = std::stoi(args[1]);
    if (vkInt <= 0 || vkInt > 255) {
      return MakeErrorJson("invalid_arguments", "vkCode must be in [1, 255]");
    }
    uint32_t modMask = args.size() >= 3 ? static_cast<uint32_t>(std::stoul(args[2])) : 0u;
    WORD vk = static_cast<WORD>(vkInt);

    if (modMask != 0) {
      std::vector<INPUT> modDown;
      AppendModifiersTracked(modDown, modMask, false);
      if (!SendInputsChecked(modDown, true)) {
        auto released = EmergencyReleaseLedgerLocked();
        if (gFaultListenerLost.load(std::memory_order_acquire)) return MakeAbortJson(myEpoch, released);
        return MakeErrorJson("send_input_failed", "SendInput modifier down failed.");
      }
      if (!SleepInterruptibleMs(6, myEpoch)) return MakeAbortJson(myEpoch, EmergencyReleaseLedgerLocked());
    }

    {
      std::vector<INPUT> keyDown;
      AppendVk(keyDown, vk, false);
      gLedger.vkCodes.push_back(vk);
      if (!SendInputsChecked(keyDown, modMask == 0)) {
        auto released = EmergencyReleaseLedgerLocked();
        if (gFaultListenerLost.load(std::memory_order_acquire)) return MakeAbortJson(myEpoch, released);
        return MakeErrorJson("send_input_failed", "SendInput key down failed.");
      }
    }
    bool okWait = SleepInterruptibleMs(10, myEpoch);
    {
      std::vector<INPUT> keyUp;
      AppendVk(keyUp, vk, true);
      SendInputsChecked(keyUp, false);
      auto it = std::find(gLedger.vkCodes.rbegin(), gLedger.vkCodes.rend(), vk);
      if (it != gLedger.vkCodes.rend()) gLedger.vkCodes.erase(std::next(it).base());
    }

    if (modMask != 0) {
      if (okWait) SleepInterruptibleMs(6, myEpoch);
      std::vector<INPUT> modUp;
      AppendModifiersTracked(modUp, modMask, true);
      SendInputsChecked(modUp, false);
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
};

int RunDaemonMode() {
  gDaemonMode.store(true, std::memory_order_release);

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
      SetTimer(rawHwnd, 1, 500, nullptr);
    }

    HHOOK mouseHook = SetWindowsHookExW(WH_MOUSE_LL, LowLevelMouseProc, nullptr, 0);
    HHOOK keyHook = SetWindowsHookExW(WH_KEYBOARD_LL, LowLevelKeyboardProc, nullptr, 0);
    const bool hooksOk = (mouseHook != nullptr && keyHook != nullptr);

    gRawInputInstalled.store(rawOk, std::memory_order_release);
    gHooksInstalled.store(hooksOk, std::memory_order_release);
    gFaultListenerLost.store(!hooksOk, std::memory_order_release);
    gMonitorHeartbeatMs.store(NowMs(), std::memory_order_release);
    gMonitorRunning.store(hooksOk, std::memory_order_release);
    monitorInitDone.store(true, std::memory_order_release);

    MSG msg{};
    while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
      TranslateMessage(&msg);
      DispatchMessageW(&msg);
    }

    if (mouseHook) UnhookWindowsHookEx(mouseHook);
    if (keyHook) UnhookWindowsHookEx(keyHook);
    if (rawHwnd) {
      KillTimer(rawHwnd, 1);
      DestroyWindow(rawHwnd);
    }
    gHooksInstalled.store(false, std::memory_order_release);
    gMonitorRunning.store(false, std::memory_order_release);
  });

  const int64_t waitStart = NowMs();
  while (!monitorInitDone.load(std::memory_order_acquire) && (NowMs() - waitStart) < 2000) {
    Sleep(5);
  }

  // Announce daemon readiness
  EmitJsonLine("{\"event\":\"ready\",\"status\":" + BuildStatusJson() + "}");

  // Async event notifier thread (emits user_preempted / listener_fault without blocking hooks)
  std::atomic<bool> shuttingDown{false};
  std::thread eventThread([&]() {
    uint64_t lastReportedPreempt = 0;
    bool lastReportedFault = false;
    while (!shuttingDown.load(std::memory_order_acquire)) {
      const uint64_t seq = gPreemptSeq.load(std::memory_order_acquire);
      if (seq != lastReportedPreempt) {
        lastReportedPreempt = seq;
        const int64_t now = NowMs();
        const int64_t until = gPreemptedUntilMs.load(std::memory_order_acquire);
        std::ostringstream oss;
        oss << "{\"event\":\"user_preempted\""
            << ",\"controlEpoch\":" << gControlEpoch.load(std::memory_order_acquire)
            << ",\"preemptKind\":\"" << PreemptKindToString(gLastPreemptKind.load(std::memory_order_acquire)) << "\""
            << ",\"retryAfterMs\":" << (until > now ? (until - now) : 0) << "}";
        EmitJsonLine(oss.str());
      }
      const bool faulted = gFaultListenerLost.load(std::memory_order_acquire);
      if (faulted && !lastReportedFault) {
        lastReportedFault = true;
        EmitJsonLine("{\"event\":\"listener_fault\",\"errorCode\":\"input_listener_unavailable\"}");
      } else if (!faulted) {
        lastReportedFault = false;
      }
      Sleep(15);
    }
  });

  // Worker thread executes queued commands while stdin reader handles instant cancel/emergency-release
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
        body = ExecuteCommandArgs(task.args);
      } catch (const std::exception& ex) {
        body = MakeErrorJson("helper_exception", ex.what());
      } catch (...) {
        body = MakeErrorJson("helper_exception", "Unknown exception in Windows helper daemon");
      }
      EmitJsonLine("{\"id\":\"" + JsonEscape(task.reqId) + "\",\"result\":" + body + "}");
    }
  });

  // Stdin reader loop: line format "<reqId>\t<cmd>[\t<arg1>\t<arg2>...]"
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
      EmitJsonLine("{\"id\":\"" + JsonEscape(reqId) + "\",\"result\":{\"ok\":true}}");
      break;
    }

    // Immediate non-blocking handling for cancel, emergency-release, status, foreground
    if (cmd == "cancel" || cmd == "emergency-release" || cmd == "status" || cmd == "foreground") {
      if (cmd == "cancel" || cmd == "emergency-release") {
        // Also flush any queued tasks immediately
        std::deque<DaemonTask> dropped;
        {
          std::lock_guard<std::mutex> lk(queueMutex);
          dropped.swap(queue);
        }
        for (const auto& d : dropped) {
          EmitJsonLine("{\"id\":\"" + JsonEscape(d.reqId) + "\",\"result\":" +
                       MakeErrorJson("cancelled", "Queued desktop control command cancelled.") + "}");
        }
      }
      std::string body = ExecuteCommandArgs(cmdArgs);
      EmitJsonLine("{\"id\":\"" + JsonEscape(reqId) + "\",\"result\":" + body + "}");
      continue;
    }

    {
      std::lock_guard<std::mutex> lk(queueMutex);
      queue.push_back(DaemonTask{std::move(reqId), std::move(cmdArgs)});
    }
    queueCv.notify_one();
  }

  shuttingDown.store(true, std::memory_order_release);
  gCancelRequested.store(true, std::memory_order_release);
  queueCv.notify_all();
  if (workerThread.joinable()) workerThread.join();
  {
    std::lock_guard<std::mutex> lk(gInjectMutex);
    EmergencyReleaseLedgerLocked();
  }
  if (eventThread.joinable()) eventThread.join();
  const DWORD monTid = gMonitorThreadId.load(std::memory_order_acquire);
  if (monTid != 0) PostThreadMessageW(monTid, WM_QUIT, 0, 0);
  if (monitorThread.joinable()) monitorThread.join();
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
