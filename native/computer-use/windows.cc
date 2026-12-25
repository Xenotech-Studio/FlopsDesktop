#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <iostream>
#include <string>
#include <vector>

namespace {

constexpr uint32_t kModShift = 1u << 0;
constexpr uint32_t kModCtrl = 1u << 1;
constexpr uint32_t kModAlt = 1u << 2;
constexpr uint32_t kModWin = 1u << 3;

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

bool SendInputsChecked(std::vector<INPUT>& inputs) {
  if (inputs.empty()) return true;
  UINT sent = SendInput(static_cast<UINT>(inputs.size()), inputs.data(), sizeof(INPUT));
  return sent == inputs.size();
}

void AppendMouseMove(std::vector<INPUT>& inputs, double physX, double physY) {
  LONG dx = 0;
  LONG dy = 0;
  MapPhysicalToVirtualAbsolute(physX, physY, &dx, &dy);
  INPUT in{};
  in.type = INPUT_MOUSE;
  in.mi.dx = dx;
  in.mi.dy = dy;
  in.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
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
  inputs.push_back(in);
}

void AppendModifiers(std::vector<INPUT>& inputs, uint32_t mask, bool up) {
  std::vector<WORD> vks;
  if (mask & kModWin) vks.push_back(VK_LWIN);
  if (mask & kModCtrl) vks.push_back(VK_CONTROL);
  if (mask & kModAlt) vks.push_back(VK_MENU);
  if (mask & kModShift) vks.push_back(VK_SHIFT);
  if (!up) {
    for (WORD vk : vks) AppendVk(inputs, vk, false);
  } else {
    for (auto it = vks.rbegin(); it != vks.rend(); ++it) AppendVk(inputs, *it, true);
  }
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

void PrintJsonError(const char* code, const char* message) {
  std::cout << "{\"ok\":false,\"errorCode\":\"" << code << "\",\"error\":\"" << message << "\"}\n";
}

}  // namespace

int wmain(int argc, wchar_t** argv) {
  EnablePerMonitorDpiAwareness();

  if (argc < 2) {
    PrintJsonError("invalid_arguments", "missing command");
    return 1;
  }

  std::wstring cmd(argv[1]);

  if (cmd == L"status") {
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
    const bool fgElevated = desktopOk ? IsWindowProcessElevated(GetForegroundWindow()) : false;
    std::cout << "{\"ok\":true,\"platform\":\"win32\""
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
              << "}\n";
    return 0;
  }

  if (!IsInputDesktopAccessible()) {
    PrintJsonError("input_desktop_unavailable", "Windows interactive input desktop is locked or unavailable.");
    return 1;
  }

  if (cmd == L"move" && argc == 4) {
    double x = _wtof(argv[2]);
    double y = _wtof(argv[3]);
    std::vector<INPUT> inputs;
    AppendMouseMove(inputs, x, y);
    if (!SendInputsChecked(inputs)) {
      PrintJsonError("send_input_failed", "SendInput failed (target window may be elevated / UIPI blocked).");
      return 1;
    }
    std::cout << "{\"ok\":true,\"x\":" << x << ",\"y\":" << y << "}\n";
    return 0;
  }

  if (cmd == L"click" && argc >= 4) {
    double x = _wtof(argv[2]);
    double y = _wtof(argv[3]);
    int button = argc >= 5 ? _wtoi(argv[4]) : 0;
    int clickCount = std::clamp(argc >= 6 ? _wtoi(argv[5]) : 1, 1, 3);
    uint32_t modMask = argc >= 7 ? static_cast<uint32_t>(_wtoi(argv[6])) : 0u;

    if (IsPointUipiBlocked(x, y)) {
      PrintJsonError("uipi_elevated_target", "Target window is elevated (High Integrity); Windows UIPI blocks input from a non-elevated process.");
      return 1;
    }

    DWORD downFlag = MOUSEEVENTF_LEFTDOWN;
    DWORD upFlag = MOUSEEVENTF_LEFTUP;
    if (button == 1) {
      downFlag = MOUSEEVENTF_RIGHTDOWN;
      upFlag = MOUSEEVENTF_RIGHTUP;
    } else if (button == 2) {
      downFlag = MOUSEEVENTF_MIDDLEDOWN;
      upFlag = MOUSEEVENTF_MIDDLEUP;
    }

    std::vector<INPUT> moveIn;
    AppendMouseMove(moveIn, x, y);
    if (!SendInputsChecked(moveIn)) {
      PrintJsonError("send_input_failed", "SendInput move failed.");
      return 1;
    }
    Sleep(8);

    if (modMask != 0) {
      std::vector<INPUT> modDown;
      AppendModifiers(modDown, modMask, false);
      SendInputsChecked(modDown);
      Sleep(6);
    }

    for (int i = 0; i < clickCount; ++i) {
      std::vector<INPUT> clickIn;
      INPUT d{};
      d.type = INPUT_MOUSE;
      d.mi.dwFlags = downFlag;
      INPUT u{};
      u.type = INPUT_MOUSE;
      u.mi.dwFlags = upFlag;
      clickIn.push_back(d);
      clickIn.push_back(u);
      if (!SendInputsChecked(clickIn)) {
        if (modMask != 0) {
          std::vector<INPUT> modUp;
          AppendModifiers(modUp, modMask, true);
          SendInputsChecked(modUp);
        }
        PrintJsonError("send_input_failed", "SendInput click failed (possible UIPI block).");
        return 1;
      }
      if (i + 1 < clickCount) Sleep(25);
    }

    if (modMask != 0) {
      Sleep(6);
      std::vector<INPUT> modUp;
      AppendModifiers(modUp, modMask, true);
      SendInputsChecked(modUp);
    }

    std::cout << "{\"ok\":true,\"x\":" << x << ",\"y\":" << y << ",\"clickCount\":" << clickCount << "}\n";
    return 0;
  }

  if (cmd == L"scroll" && argc == 6) {
    double x = _wtof(argv[2]);
    double y = _wtof(argv[3]);
    double deltaX = _wtof(argv[4]);
    double deltaY = _wtof(argv[5]);

    if (IsPointUipiBlocked(x, y)) {
      PrintJsonError("uipi_elevated_target", "Target window is elevated (High Integrity); Windows UIPI blocks scroll input from a non-elevated process.");
      return 1;
    }

    std::vector<INPUT> moveIn;
    AppendMouseMove(moveIn, x, y);
    if (!SendInputsChecked(moveIn)) {
      PrintJsonError("send_input_failed", "SendInput move before scroll failed.");
      return 1;
    }
    Sleep(8);

    std::vector<INPUT> scrollIn;
    // Unified contract: deltaY > 0 scrolls down; Win32 MOUSEEVENTF_WHEEL positive scrolls up.
    if (std::fabs(deltaY) > 0.001) {
      INPUT in{};
      in.type = INPUT_MOUSE;
      in.mi.dwFlags = MOUSEEVENTF_WHEEL;
      in.mi.mouseData = static_cast<DWORD>(static_cast<LONG>(std::llround(-deltaY)));
      scrollIn.push_back(in);
    }
    // Unified contract: deltaX > 0 scrolls right; Win32 MOUSEEVENTF_HWHEEL positive scrolls right.
    if (std::fabs(deltaX) > 0.001) {
      INPUT in{};
      in.type = INPUT_MOUSE;
      in.mi.dwFlags = MOUSEEVENTF_HWHEEL;
      in.mi.mouseData = static_cast<DWORD>(static_cast<LONG>(std::llround(deltaX)));
      scrollIn.push_back(in);
    }
    if (!SendInputsChecked(scrollIn)) {
      PrintJsonError("send_input_failed", "SendInput scroll failed.");
      return 1;
    }
    std::cout << "{\"ok\":true,\"x\":" << x << ",\"y\":" << y
              << ",\"deltaX\":" << deltaX << ",\"deltaY\":" << deltaY << "}\n";
    return 0;
  }

  if (cmd == L"type-b64" && argc == 3) {
    if (IsTargetWindowUipiBlocked(GetForegroundWindow())) {
      PrintJsonError("uipi_elevated_target", "Foreground window is elevated (High Integrity); Windows UIPI blocks keyboard input from a non-elevated process.");
      return 1;
    }
    std::wstring b64Wide(argv[2]);
    std::string b64Ascii;
    b64Ascii.reserve(b64Wide.size());
    for (wchar_t ch : b64Wide) {
      if (ch > 0x7F) {
        PrintJsonError("invalid_arguments", "invalid non-ASCII base64 payload");
        return 1;
      }
      b64Ascii.push_back(static_cast<char>(ch));
    }
    std::string utf8;
    if (!DecodeBase64(b64Ascii, &utf8)) {
      PrintJsonError("invalid_arguments", "invalid base64 payload");
      return 1;
    }
    int wideLen = MultiByteToWideChar(CP_UTF8, 0, utf8.data(), static_cast<int>(utf8.size()), nullptr, 0);
    std::wstring wide(static_cast<size_t>(std::max(0, wideLen)), L'\0');
    if (wideLen > 0) {
      MultiByteToWideChar(CP_UTF8, 0, utf8.data(), static_cast<int>(utf8.size()), wide.data(), wideLen);
    }

    std::vector<INPUT> inputs;
    inputs.reserve(wide.size() * 2);
    for (size_t i = 0; i < wide.size(); ++i) {
      wchar_t ch = wide[i];
      if (ch == L'\r') {
        if (i + 1 < wide.size() && wide[i + 1] == L'\n') continue;
        AppendVk(inputs, VK_RETURN, false);
        AppendVk(inputs, VK_RETURN, true);
        continue;
      }
      if (ch == L'\n') {
        AppendVk(inputs, VK_RETURN, false);
        AppendVk(inputs, VK_RETURN, true);
        continue;
      }
      if (ch == L'\t') {
        AppendVk(inputs, VK_TAB, false);
        AppendVk(inputs, VK_TAB, true);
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
      inputs.push_back(down);
      inputs.push_back(up);
    }

    if (!SendInputsChecked(inputs)) {
      PrintJsonError("send_input_failed", "SendInput text failed (possible UIPI block).");
      return 1;
    }
    std::cout << "{\"ok\":true,\"codeUnits\":" << wide.size() << "}\n";
    return 0;
  }

  if (cmd == L"press" && argc >= 3) {
    if (IsTargetWindowUipiBlocked(GetForegroundWindow())) {
      PrintJsonError("uipi_elevated_target", "Foreground window is elevated (High Integrity); Windows UIPI blocks keyboard input from a non-elevated process.");
      return 1;
    }
    int vkInt = _wtoi(argv[2]);
    if (vkInt <= 0 || vkInt > 255) {
      PrintJsonError("invalid_arguments", "vkCode must be in [1, 255]");
      return 1;
    }
    uint32_t modMask = argc >= 4 ? static_cast<uint32_t>(_wtoi(argv[3])) : 0u;
    WORD vk = static_cast<WORD>(vkInt);

    std::vector<INPUT> inputs;
    if (modMask != 0) AppendModifiers(inputs, modMask, false);
    AppendVk(inputs, vk, false);
    AppendVk(inputs, vk, true);
    if (modMask != 0) AppendModifiers(inputs, modMask, true);

    if (!SendInputsChecked(inputs)) {
      PrintJsonError("send_input_failed", "SendInput key press failed.");
      return 1;
    }
    std::cout << "{\"ok\":true,\"keyCode\":" << vkInt << "}\n";
    return 0;
  }

  PrintJsonError("invalid_arguments", "unsupported command or argument count");
  return 1;
}
