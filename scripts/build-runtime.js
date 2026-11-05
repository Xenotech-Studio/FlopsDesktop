#!/usr/bin/env node

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const rootDir = path.resolve(__dirname, "..");
const runtimeSource = path.join(rootDir, "python_core", "runtime.py");
const platformKey = process.platform;
const runtimeDistDir = path.join(rootDir, "build", "runtime", platformKey);
const workDir = path.join(rootDir, "build", ".pyinstaller-runtime");
const bundleDirName = "flops-core";
const binaryName = process.platform === "win32" ? "flops-core.exe" : "flops-core";

function run(command, args) {
  const result = spawnSync(command, args, { stdio: "inherit", cwd: rootDir });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    process.exit(result.status || 1);
  }
}

if (!fs.existsSync(runtimeSource)) {
  console.error(`runtime source not found: ${runtimeSource}`);
  process.exit(1);
}

fs.mkdirSync(runtimeDistDir, { recursive: true });
fs.mkdirSync(workDir, { recursive: true });
fs.rmSync(path.join(runtimeDistDir, bundleDirName), { recursive: true, force: true });
fs.rmSync(path.join(runtimeDistDir, binaryName), { recursive: true, force: true });

// Core 通过 python_core/shared/core_version.py 读同包内 version.txt / changelog.json；
// PyInstaller 不会自动收集这些非 .py 文件，需显式打入，否则打包后 core_version 恒为空。
const addDataSep = process.platform === "win32" ? ";" : ":";
const coreVersionTxt = path.join(rootDir, "python_core", "version.txt");
const coreChangelogJson = path.join(rootDir, "python_core", "changelog.json");
const addDataArgs = [];
for (const absPath of [coreVersionTxt, coreChangelogJson]) {
  if (fs.existsSync(absPath)) {
    addDataArgs.push(
      "--add-data",
      `${path.resolve(absPath)}${addDataSep}python_core`,
    );
  }
}

// Windows 交互式终端现在走纯 ctypes 的 executor/conpty.py（零外部依赖、无 C 扩展/DLL），
// PyInstaller 的 AST 扫描当普通源码模块就能收全，不再需要为 pywinpty 做 --collect-all。

// Windows 上 PATH 通常是 `python`,Linux/macOS 通常是 `python3`。两个都试,哪个
// 能 `--version` 通就用哪个,避免环境差异（比如 Win Store python 没装 alias）。
function detectPython() {
  const order = process.platform === "win32" ? ["python", "python3"] : ["python3", "python"];
  for (const cmd of order) {
    const r = spawnSync(cmd, ["--version"], { stdio: "pipe" });
    if (!r.error && r.status === 0) return cmd;
  }
  return null;
}
const py = detectPython();
if (!py) {
  console.error("Could not find python or python3 on PATH.");
  process.exit(1);
}

// build 前自动装 python_core/requirements.txt（pip 自身幂等,装过的不动）。
// 失败不阻塞:可能缺 C 编译器装 cryptography 之类,让用户自己处理;真缺包会在
// PyInstaller hidden-import 阶段或运行时再次暴露。
const requirements = path.join(rootDir, "python_core", "requirements.txt");
if (fs.existsSync(requirements)) {
  console.log(`pip install -r ${requirements} ...`);
  const pipResult = spawnSync(py, ["-m", "pip", "install", "-r", requirements], {
    stdio: "inherit",
    cwd: rootDir,
  });
  if (pipResult.error) {
    console.warn(`[warn] pip install 启动失败: ${pipResult.error.message} — 继续构建`);
  } else if (pipResult.status !== 0) {
    console.warn(`[warn] pip install 退出码 ${pipResult.status} — 继续构建`);
  }
}

run(py, [
  "-m",
  "PyInstaller",
  "--noconfirm",
  "--clean",
  "--onedir",
  "--name",
  bundleDirName,
  "--distpath",
  runtimeDistDir,
  "--workpath",
  workDir,
  "--specpath",
  workDir,
  ...addDataArgs,
  // Pillow 在 runtime_service.py 是函数体 try-import (_maybe_resize_image_for_vision),
  // PyInstaller AST 扫描会漏 PIL 内部插件子模块 (JpegImagePlugin / PngImagePlugin / ...)。
  // 显式 collect-all PIL,确保 local_read_file 读图分支在 bundled 包里能跑。
  "--collect-all=PIL",
  "--collect-all=pymupdf",
  "--hidden-import=fitz",
  "--collect-all=docx",
  // SRP 登录链路（client/srp_client.py: from argon2.low_level import ...）。
  // argon2-cffi 22.x 起把 C bindings 拆到独立 _argon2_cffi_bindings 包,
  // 通过 cffi 运行时动态加载扩展,PyInstaller AST 追不到 → bundled core 在
  // /core/auth/login 触发 srp_login 时 ModuleNotFoundError: argon2。
  // 用 --hidden-import 而非 --collect-all:_argon2_cffi_bindings 是单个 C 扩展
  // 模块而非含 __init__.py 的包,在 Windows 上 collect-all 会报 "not a package"
  // warning。PyInstaller 的 --hidden-import 一个 flag 只收一个模块名,逗号分隔
  // 会被当成单个奇怪模块名 → 重复三次列全。argon2 / argon2.low_level 顶层
  // import 实际能被 AST 追到,这里属防御性冗余。
  "--hidden-import=argon2",
  "--hidden-import=argon2.low_level",
  "--hidden-import=_argon2_cffi_bindings",
  // srptools (client/srp_client.py: from srptools import SRPClientSession ...) 是纯 Python
  // 包,理论上 AST 能追到,但有用户在 Windows bundled core 上跑 flops login 仍报
  // ModuleNotFoundError: srptools。怀疑 PyInstaller 在某些 Python 环境下漏扫顶层 from import,
  // 显式声明保险。
  "--hidden-import=srptools",
  // setuptools 84 起不再 vendor appdirs/packaging 到 pkg_resources.extern 下；
  // pkg_resources 的 PyInstaller runtime hook（pyi_rth_pkgres）在 pkg_resources/extern/__init__.py
  // 里用 load_module 动态 import 这两个包，AST 静态扫描追不到 → 不打包 → 运行时
  // ImportError: The 'appdirs' package is required，启动即崩。旧版 setuptools 靠 vendored
  // 模块侥幸能跑，构建机 setuptools 升级后就漏了，显式声明保底。
  "--hidden-import=appdirs",
  "--hidden-import=packaging",
  runtimeSource,
]);

const outputPath = path.join(runtimeDistDir, bundleDirName, binaryName);
if (!fs.existsSync(outputPath)) {
  console.error(`runtime binary not generated: ${outputPath}`);
  process.exit(1);
}
console.log(`built runtime binary: ${outputPath}`);
