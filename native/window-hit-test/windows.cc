#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <dwmapi.h>

#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cwchar>
#include <iostream>
#include <limits>
#include <sstream>
#include <string>
#include <unordered_set>
#include <vector>

// Dedicated, strictly read-only Windows top-level window hit-test helper.
//
// Security & UX guarantees:
// - Installs ZERO keyboard/mouse hooks (no WH_MOUSE_LL, no WH_KEYBOARD_LL, no Raw Input).
// - Performs ZERO input injection and touches ZERO Computer Use state.
// - Returns ONLY numeric { pid, windowId, x, y, width, height } geometry — ZERO window titles or text.
// - Per-Monitor DPI Aware v2 so coordinates match Electron screen.dipToScreenPoint() 1:1.

namespace {

constexpr int kAbiVersion = 1;
constexpr size_t kMaxSnapshotWindows = 64;

void EnablePerMonitorDpiAwareness() {
  HMODULE user32 = GetModuleHandleW(L"user32.dll");
  if (user32) {
    using SetCtxFn = BOOL(WINAPI*)(DPI_AWARENESS_CONTEXT);
    auto setCtx = reinterpret_cast<SetCtxFn>(GetProcAddress(user32, "SetProcessDpiAwarenessContext"));
    if (setCtx && setCtx(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)) {
      return;
    }
  }
  SetProcessDPIAware();
}

bool IsInputDesktopAccessible() {
  HDESK desk = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS);
  if (!desk) return false;
  CloseDesktop(desk);
  return true;
}

bool IsWindowDwmCloaked(HWND hwnd) {
  if (!hwnd) return false;
  DWORD cloaked = 0;
  constexpr DWORD kDwmwaCloaked = 14;
  return SUCCEEDED(DwmGetWindowAttribute(hwnd, kDwmwaCloaked, &cloaked, sizeof(cloaked))) && cloaked != 0;
}

bool GetVisibleWindowFrameRect(HWND hwnd, RECT* out) {
  if (!hwnd || !out) return false;
  constexpr DWORD kDwmwaExtendedFrameBounds = 9;
  if (SUCCEEDED(DwmGetWindowAttribute(hwnd, kDwmwaExtendedFrameBounds, out, sizeof(*out))) &&
      out->right > out->left && out->bottom > out->top) {
    return true;
  }
  if (GetWindowRect(hwnd, out) && out->right > out->left && out->bottom > out->top) {
    return true;
  }
  return false;
}

bool IsDesktopShellWindow(HWND hwnd) {
  wchar_t cls[64]{};
  const int len = GetClassNameW(hwnd, cls, 63);
  if (len <= 0) return false;
  return wcscmp(cls, L"Progman") == 0 || wcscmp(cls, L"WorkerW") == 0;
}

bool IsClickThroughOrInvisibleOverlay(HWND hwnd) {
  const LONG_PTR exStyle = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
  // Click-through layered overlays (our own drag preview, Computer Use border/HUD,
  // or third-party screen-recorder/game overlays) do not receive pointer clicks.
  if ((exStyle & (WS_EX_TRANSPARENT | WS_EX_LAYERED)) == (WS_EX_TRANSPARENT | WS_EX_LAYERED)) {
    return true;
  }
  if ((exStyle & (WS_EX_TRANSPARENT | WS_EX_NOACTIVATE)) == (WS_EX_TRANSPARENT | WS_EX_NOACTIVATE)) {
    return true;
  }
  if ((exStyle & WS_EX_LAYERED) != 0) {
    BYTE alpha = 255;
    DWORD flags = 0;
    if (GetLayeredWindowAttributes(hwnd, nullptr, &alpha, &flags) &&
        (flags & LWA_ALPHA) != 0 && alpha <= 2) {
      return true;
    }
  }
  return false;
}

bool ParseStrictInt(const std::string& s, int* out) {
  if (s.empty() || !out) return false;
  char* end = nullptr;
  long long v = std::strtoll(s.c_str(), &end, 10);
  if (!end || *end != '\0') return false;
  if (v < std::numeric_limits<int>::min() || v > std::numeric_limits<int>::max()) return false;
  *out = static_cast<int>(v);
  return true;
}

bool ParseStrictUInt64(const std::string& s, uint64_t* out) {
  if (s.empty() || !out || s[0] == '-') return false;
  char* end = nullptr;
  unsigned long long v = std::strtoull(s.c_str(), &end, 10);
  if (!end || *end != '\0') return false;
  *out = static_cast<uint64_t>(v);
  return true;
}

std::unordered_set<uint64_t> ParseExcludeCsv(const std::string& csv) {
  std::unordered_set<uint64_t> out;
  if (csv.empty() || csv == "0") return out;
  size_t pos = 0;
  while (pos <= csv.size() && out.size() < 64) {
    const size_t comma = csv.find(',', pos);
    const std::string tok = (comma == std::string::npos) ? csv.substr(pos) : csv.substr(pos, comma - pos);
    uint64_t h = 0;
    if (!tok.empty() && ParseStrictUInt64(tok, &h) && h > 0) {
      out.insert(h);
    }
    if (comma == std::string::npos) break;
    pos = comma + 1;
  }
  return out;
}

std::string JsonEscape(const std::string& s) {
  std::string out;
  out.reserve(s.size() + 8);
  for (unsigned char c : s) {
    if (c == '\\') out += "\\\\";
    else if (c == '"') out += "\\\"";
    else if (c == '\n') out += "\\n";
    else if (c == '\r') out += "\\r";
    else if (c == '\t') out += "\\t";
    else if (c >= 0x20) out.push_back(static_cast<char>(c));
  }
  return out;
}

struct HitResult {
  bool valid = false;
  bool ambiguous = false;
  bool onEmptyDesktop = false;
  DWORD pid = 0;
  uint64_t windowId = 0;
};

HitResult HitTestZOrderAtPoint(LONG px, LONG py, const std::unordered_set<uint64_t>& excludeHwnds) {
  HitResult out;
  if (!IsInputDesktopAccessible()) {
    out.ambiguous = true;
    return out;
  }

  struct Ctx {
    POINT pt;
    const std::unordered_set<uint64_t>* excludeHwnds;
    bool matched;
    HitResult res;
  } ctx{{px, py}, &excludeHwnds, false, out};

  EnumWindows(
      [](HWND h, LPARAM lp) -> BOOL {
        auto* c = reinterpret_cast<Ctx*>(lp);
        if (!IsWindowVisible(h) || IsIconic(h) || IsWindowDwmCloaked(h)) return TRUE;
        const uint64_t hval = static_cast<uint64_t>(reinterpret_cast<uintptr_t>(h));
        if (c->excludeHwnds->count(hval) > 0) return TRUE;
        if (IsClickThroughOrInvisibleOverlay(h)) return TRUE;
        if (IsDesktopShellWindow(h)) return TRUE;
        RECT rc{};
        if (!GetVisibleWindowFrameRect(h, &rc)) return TRUE;
        if ((rc.right - rc.left) <= 1 || (rc.bottom - rc.top) <= 1) return TRUE;
        if (!PtInRect(&rc, c->pt)) return TRUE;

        DWORD pid = 0;
        GetWindowThreadProcessId(h, &pid);
        if (pid == 0) {
          c->res.ambiguous = true;
          c->matched = true;
          return FALSE;
        }
        c->res.valid = true;
        c->res.pid = pid;
        c->res.windowId = hval;
        c->matched = true;
        return FALSE;
      },
      reinterpret_cast<LPARAM>(&ctx));

  if (!ctx.matched && !ctx.res.ambiguous) {
    ctx.res.valid = true;
    ctx.res.onEmptyDesktop = true;
  }
  return ctx.res;
}

struct ZOrderWindowEntry {
  DWORD pid = 0;
  uint64_t windowId = 0;
  LONG x = 0;
  LONG y = 0;
  LONG width = 0;
  LONG height = 0;
};

std::string HandleHitTestPoint(const std::vector<std::string>& args) {
  int px = 0;
  int py = 0;
  if (args.size() < 3 || !ParseStrictInt(args[1], &px) || !ParseStrictInt(args[2], &py)) {
    return "{\"ok\":false,\"errorCode\":\"invalid_arguments\",\"error\":\"hit-test-point requires <px> <py> [excludeCsv]\"}";
  }
  const std::unordered_set<uint64_t> excludes =
      (args.size() >= 4) ? ParseExcludeCsv(args[3]) : std::unordered_set<uint64_t>{};
  const HitResult hit = HitTestZOrderAtPoint(static_cast<LONG>(px), static_cast<LONG>(py), excludes);
  std::ostringstream oss;
  oss << "{\"ok\":true,\"valid\":" << ((hit.valid && !hit.ambiguous) ? "true" : "false")
      << ",\"ambiguous\":" << (hit.ambiguous ? "true" : "false")
      << ",\"onEmptyDesktop\":" << (hit.onEmptyDesktop ? "true" : "false")
      << ",\"pid\":" << hit.pid
      << ",\"windowId\":" << hit.windowId << "}";
  return oss.str();
}

std::string HandleZOrderSnapshot(const std::vector<std::string>& args) {
  if (!IsInputDesktopAccessible()) {
    return "{\"ok\":false,\"errorCode\":\"desktop_unavailable\",\"error\":\"input desktop inaccessible\"}";
  }
  const std::unordered_set<uint64_t> excludes =
      (args.size() >= 2) ? ParseExcludeCsv(args[1]) : std::unordered_set<uint64_t>{};

  struct Ctx {
    const std::unordered_set<uint64_t>* excludeHwnds;
    std::vector<ZOrderWindowEntry> items;
  } ctx{&excludes, {}};
  ctx.items.reserve(kMaxSnapshotWindows);

  EnumWindows(
      [](HWND h, LPARAM lp) -> BOOL {
        auto* c = reinterpret_cast<Ctx*>(lp);
        if (c->items.size() >= kMaxSnapshotWindows) return FALSE;
        if (!IsWindowVisible(h) || IsIconic(h) || IsWindowDwmCloaked(h)) return TRUE;
        const uint64_t hval = static_cast<uint64_t>(reinterpret_cast<uintptr_t>(h));
        if (c->excludeHwnds->count(hval) > 0) return TRUE;
        if (IsClickThroughOrInvisibleOverlay(h)) return TRUE;
        if (IsDesktopShellWindow(h)) return TRUE;
        RECT rc{};
        if (!GetVisibleWindowFrameRect(h, &rc)) return TRUE;
        const LONG w = rc.right - rc.left;
        const LONG hgt = rc.bottom - rc.top;
        if (w <= 1 || hgt <= 1) return TRUE;
        DWORD pid = 0;
        GetWindowThreadProcessId(h, &pid);
        if (pid == 0) return TRUE;
        c->items.push_back({pid, hval, rc.left, rc.top, w, hgt});
        return TRUE;
      },
      reinterpret_cast<LPARAM>(&ctx));

  std::ostringstream oss;
  oss << "{\"ok\":true,\"abiVersion\":" << kAbiVersion << ",\"windows\":[";
  for (size_t i = 0; i < ctx.items.size(); ++i) {
    if (i > 0) oss << ",";
    const auto& it = ctx.items[i];
    oss << "{\"pid\":" << it.pid
        << ",\"windowId\":" << it.windowId
        << ",\"x\":" << it.x
        << ",\"y\":" << it.y
        << ",\"width\":" << it.width
        << ",\"height\":" << it.height << "}";
  }
  oss << "]}";
  return oss.str();
}

std::string DispatchCommand(const std::vector<std::string>& args) {
  if (args.empty()) {
    return "{\"ok\":false,\"errorCode\":\"invalid_arguments\",\"error\":\"missing command\"}";
  }
  const std::string& cmd = args[0];
  if (cmd == "ping") {
    std::ostringstream oss;
    oss << "{\"ok\":true,\"abiVersion\":" << kAbiVersion << "}";
    return oss.str();
  }
  if (cmd == "hit-test-point") {
    return HandleHitTestPoint(args);
  }
  if (cmd == "zorder-snapshot") {
    return HandleZOrderSnapshot(args);
  }
  return "{\"ok\":false,\"errorCode\":\"unknown_command\",\"error\":\"unsupported command\"}";
}

int RunDaemonMode() {
  std::string line;
  while (std::getline(std::cin, line)) {
    while (!line.empty() && (line.back() == '\r' || line.back() == '\n')) {
      line.pop_back();
    }
    if (line.empty()) continue;

    std::vector<std::string> parts;
    size_t start = 0;
    while (start <= line.size()) {
      const size_t tab = line.find('\t', start);
      if (tab == std::string::npos) {
        parts.push_back(line.substr(start));
        break;
      }
      parts.push_back(line.substr(start, tab - start));
      start = tab + 1;
    }
    if (parts.size() < 2) continue;

    const std::string& reqId = parts[0];
    std::vector<std::string> cmdArgs(parts.begin() + 1, parts.end());
    if (cmdArgs[0] == "shutdown") {
      std::cout << "{\"id\":\"" << JsonEscape(reqId) << "\",\"result\":{\"ok\":true}}\n" << std::flush;
      break;
    }
    const std::string res = DispatchCommand(cmdArgs);
    std::cout << "{\"id\":\"" << JsonEscape(reqId) << "\",\"result\":" << res << "}\n" << std::flush;
  }
  return 0;
}

}  // namespace

int main(int argc, char* argv[]) {
  EnablePerMonitorDpiAwareness();
  std::setvbuf(stdout, nullptr, _IONBF, 0);
  if (argc >= 2 && std::string(argv[1]) == "--daemon") {
    return RunDaemonMode();
  }
  std::vector<std::string> args;
  for (int i = 1; i < argc; ++i) {
    args.emplace_back(argv[i]);
  }
  std::cout << DispatchCommand(args) << "\n" << std::flush;
  return 0;
}
