# Experimental Electron macOS WebAuthn Hybrid QR (caBLEv2) Adapter

> **默认关闭 · 与正式发布链路完全隔离**
> 默认开发、安装、打包、签名、公证与自动更新 **100% 沿用官方 Electron**；本目录不修改 `node_modules`、不锁死 Electron 版本、不加必需的 `postinstall` 编译，也不维护长期私有 fork。

## 1. 分层设计（升级无痛原则）

| 层 | 所在位置 | 是否依赖 Electron 版本 | 说明 |
|---|---|---|---|
| **可复用产品层** | `main/webauthn/qrSvg.js`、`main/webauthn/webauthnPrompt.js`、`bridge/cobrowser-webauthn-prompt.*` | **完全无关** | 本地零依赖 ISO/IEC 18004 QR 矩阵渲染（不外发网络、不进网页/日志/AI/共享帧流）+ 独立沙箱本机可信确认窗 + 切页/导航/锁屏/超时销毁。升级 Electron 时**无需重写**。 |
| **唯一最薄适配层** | `main/webauthn/systemWebAuthnManager.js`（默认关闭） | **仅依赖 3 个事件名契约** | 仅当显式开启 `FLOPS_EXPERIMENTAL_WEBAUTHN_HYBRID_QR=1` 且为 macOS 时注册 `webauthn-hybrid-qr` / `-status` / `-closed`；运行官方 Electron 时事件不会触发，自动安全停用实验且不影响其他认证器。 |
| **独立实验补丁** | `experiments/electron-webauthn-hybrid-qr/patches/electron-v45.0.0-webauthn-hybrid-qr.patch` | **绑定精确上游文件** | 仅改 2 个文件（`electron_authenticator_request_client_delegate.{h,cc}`），复用 Chromium 已有的 `device::cablev2::qr::Encode` 与 `FidoDiscoveryFactory::set_cable_data` / `set_network_context_factory`；不复制 `chrome/browser/webauthn/`，不传任何认证材料/密钥/challenge 给 JS。 |

## 2. 一键升级兼容性检查

每次计划升级官方 Electron 版本（例如 `v45.x` → `v46.0.0` / `v47.0.0`）前，直接执行：

```bash
node experiments/electron-webauthn-hybrid-qr/check-compat.cjs --electron-version v46.0.0
# 或针对本地已检出的源码目录：
node experiments/electron-webauthn-hybrid-qr/check-compat.cjs --upstream-dir /path/to/electron --chromium-dir /path/to/chromium
```

- 仅下载约 25 KB 精确上游文件在临时沙箱执行接口契约检查与 `git apply --check`，不污染仓库。
- **失败时的强制策略**：明确报错，**仅停用本扫码实验（保持默认 OFF），继续正常升级官方 Electron**，绝不阻塞安全更新或悄悄沿用旧 Electron 内核。
- **验证边界**：`COMPATIBLE` 仅表示补丁可无冲突应用且头文件符号匹配，**不代表已完成 C++ 编译、链接或真机 iPhone 扫码验证**。

### 已实测的上游版本兼容矩阵（仅小体积上游源码 + `git apply --check` + 头文件契约，非编译/真机）

| Electron 上游 Ref | 对应 Chromium Tag | `git apply --check` | 头文件契约 | 综合判定 | 说明 |
|---|---|---|---|---|---|
| `v45.0.0` | `156.0.8078.48` | PASS | PASS | `COMPATIBLE` | 精确基线版本 |
| `45-x-y` | `156.0.8078.159` | PASS | PASS | `COMPATIBLE` | 同大版本安全更新零代码修改复用（仅重编） |
| `46-x-y` | `160.0.8195.45` | PASS | FAIL | `INCOMPATIBLE` | Chromium 160 将 `set_network_context_factory` 合并为 `set_cable_data` 第 3 参数；检查器提前拦截并指导仅停用实验、照常升级官方 Electron |
| `main` (v47 nightly) | `162.0.8224.0` | PASS | FAIL | `INCOMPATIBLE` | 同上（Chromium 162 保持 3 参 `set_cable_data`） |

## 3. 原生依赖、权限、网络与分发条件

- **macOS 蓝牙权限（CoreBluetooth TCC）**：
  - Chromium `device/fido/cable/v2_discovery.cc` 在 macOS 通过 CoreBluetooth 监听附近手机发出的加密 BLE 广播以验证近距性。
  - 若未来在打包 `.app` 中启用该实验，须在 macOS `Info.plist` 补加 `NSBluetoothAlwaysUsageDescription`（否则 macOS 11+ 调用 CoreBluetooth 会被 TCC 终止）；当前因实验默认关闭，**暂未改动正式 `package.json` 的打包声明与签名配置**。
- **网络依赖（caBLEv2 中继）**：
  - 手机扫码后由手机与桌面端各自通过 WSS（TLS 443）连接 FIDO hybrid 中继服务器（iOS 使用 Apple `cable.auth.com`，Android 使用 Google `cable.ua5v.com`）。
  - 桌面端经 Chromium `StoragePartition::GetNetworkContext()` 走 CoBrowser 网络/代理配置；弱网或代理屏蔽 WSS 443 时会连接失败并触发原生超时/取消。
- **开源许可与分发**：
  - Electron 为 MIT 许可，Chromium 为 BSD-3-Clause 许可；分发基于官方源码编译的实验二进制需遵守两者 NOTICE/LICENSE 归属，并满足 macOS Hardened Runtime + Developer ID 签名与公证（无需 Apple 浏览器受管权限 `com.apple.developer.web-browser.public-key-credential`，不触碰 iCloud 私库）。

## 4. 下一次升级 Electron 的操作步骤与改动分类

1. **升级官方 Electron（日常 0 阻力）**：正常更新 `package.json` 中的官方 `electron` 版本即可；实验默认关闭，不会阻塞任何开发/发版。
2. **判断“只需重编” vs “需要改代码”**：
   - 运行 `check-compat.cjs --electron-version <目标版本>`。
   - 若返回 **`COMPATIBLE`**：源码无需改动；如仍需实验二进制，仅在独立构建机基于新版本源码应用补丁后**重新编译**即可。
   - 若返回 **`NEEDS_REBASE`**：Chromium 接口未变，仅 Electron 委托上下文行漂移 → 仅 rebase 2 个文件的小补丁（通常 ~0.5 人日）。
   - 若返回 **`INCOMPATIBLE`**：Chromium `ConfigureDiscoveries` / `FidoDiscoveryFactory` / `cablev2::qr::Encode` 签名变化 → 需适配 C++ 补丁（通常 ~1–2 人日）；在适配完成前保持官方 Electron 正常运行、实验关闭。
3. **上游官方支持后如何删除适配层**：
   - 当官方 Electron 正式提供 hybrid QR API 后：
     1. 删除整个 `FlopsDesktop/experiments/electron-webauthn-hybrid-qr/` 目录；
     2. 在 `FlopsDesktop/main/webauthn/systemWebAuthnManager.js` 中把实验事件监听替换为官方事件名（或若官方自带系统 UI 则直接删除约 70 行的实验事件监听块）；
     3. 保留可复用的 `qrSvg.js`（若官方传 URI 由宿主绘制）或一并清理。

## 5. 工作量估算与当前机器编译阻塞点

- **最小可验证原型（Mac CoBrowser 网页 `get` → iPhone 扫码确认）**：
  - 代码与本地隔离验证（本次已完成）：约 0.5–1 人日；
  - 首次环境准备 + 完整 Electron/Chromium macOS arm64 编译 + 真机 iPhone 联调：需具备 **≥120–150 GB 空闲磁盘**、`depot_tools`（`gclient`/`gn`）与完整源码拉取，约 **1–2 人日**（其中 14 核 Apple Silicon 首次全量编译约 2–4 小时，单文件增量编译约 1–3 分钟）。
- **正式可发布版本（含 `create` + `get`、蓝牙权限引导、弱网/代理提示、CI 独立构建与签名公证）**：约 **1–2 人周**（如自建定制 Electron 发版流水线还需持续承担安全跟版成本）。
- **长期升级维护成本**：每次 Electron 大版本（约每 8 周）需在独立构建机重编一次实验包（~0.5 人日/次）+ 偶发 Chromium FIDO 签名变更适配（~1–2 人日/次）；**因此强烈建议日常正式版保持官方 Electron，把本补丁作为短期验证与推动上游 PR 的手段，而非长期私有 fork**。
