# macOS 构建与公证

正式构建要求 Cookie encryption fuse 开启、Developer ID 签名有效、应用与 DMG 均通过 Gatekeeper 和 stapler。任何预检、公证或发布门禁失败都使构建非零退出；不把跳过公证当成功。

## 每台 Mac 首次配置

保留现有 `upload-config.json` 的 URL、token 及其他字段，仅增加以下三个顶层字段。此文件已被 `.gitignore` 忽略，每台机器单独配置，不提交、不复制到文档或示例。下列全部是占位符：

```json
{
  "FLOPS_SERVER_URL": "<保留原服务器地址>",
  "FLOPS_ACCESS_TOKEN": "<保留原上传令牌>",
  "APPLE_ID": "<Apple 开发者账号邮箱>",
  "APPLE_TEAM_ID": "<开发者团队 ID>",
  "APPLE_APP_SPECIFIC_PASSWORD": "<App 专用密码>"
}
```

- Apple ID：具有对应开发者团队权限的 Apple 账号。
- Team ID：Apple Developer 账号的 Membership details 中查看。
- App 专用密码：在 https://account.apple.com 的「登录与安全 → App 专用密码」生成，账号需启用双重认证。这不是 Apple 账号登录密码。只在本地文件填写真实值，建议 `chmod 600 upload-config.json`。
- 签名证书和私钥仍需安装到本机签名 keychain；这与公证凭据的本地文件存储是两件事。

安装 Xcode Command Line Tools、项目 Node/Yarn/Python 构建依赖并初始化子模块。

## 配置优先级与兼容性

1. 本地 `upload-config.json` 中完整的三个 `APPLE_*` 字段。
2. 环境变量中的同名三个字段。
3. keychain profile 回退：本地 `APPLE_KEYCHAIN_PROFILE` > 环境变量同名字段 > 既有 `flops-notarize`。可选 `APPLE_KEYCHAIN` 指定 keychain 路径，本地字段优先。

每组凭据必须完整，不跨来源拼接。配置不完整、格式错误或认证失败直接报错，不偷偷切换凭据。只含原 URL/token（包括 `serverUrl`/`accessToken` 别名）的旧配置仍然可用，上传脚本原有解析逻辑未改。没有本地公证字段时仍可使用环境变量或已有 profile。

构建 hook 读取本地文件，仅向当前构建进程设置 electron-builder 所需环境变量，不修改 shell 配置。App 与 DMG 使用同一组凭据，清除冲突的 API key 环境变量。日志只记录凭据来源，不打印凭据值；外部命令失败不回显含密码的 argv。

## 日常构建

```sh
yarn build
yarn build:mac-x64
```

默认正式构建包含签名和公证。App 由 electron-builder 公证并装订；afterSign 校验签名、Cookie fuse、Gatekeeper、stapler。DMG 单独签名、公证，必须返回 `Accepted`，随后装订和校验。DMG 的 `writeUpdateInfo: false` 避免装订改变字节导致校验和过期；自动更新使用 ZIP。

构建结束对本次 ZIP/DMG 运行发布门禁，成功标志：

- `[notarization] Credentials verified from upload-config.json; notarization is required.`
- `[notarization] PASS app: Cookie encryption fuse, signature, Gatekeeper and stapled ticket`
- `[notarization] DMG submission …: Accepted`
- `PASS Cookie encryption fuse, signature and notarization`

也可手工验证（使用实际输出文件名）：

```sh
node scripts/verify-browser-release.cjs release/<应用>-mac.zip release/<应用>.dmg
```

`yarn build quick` 明确用于本地未签名验证，会警告未公证且不可发布；上传门禁仍拒绝这类包。需要正式产物请使用 `yarn build` 或 `yarn build:upload`。

## 图标与 Windows 构建

常规构建直接读取已提交的 `assets/icon.png`、`icon.ico`、`icon.icns`，不执行图标生成，不依赖 sharp。只有修改源图时才运行 `yarn generate-app-icons`；sharp 已明确声明在 devDependencies，维护图标前运行 `yarn install --frozen-lockfile`。

依据：[electron-builder 公证环境变量](https://www.electron.build/docs/environment-variables/)、[Apple App 专用密码说明](https://support.apple.com/en-us/102654)。
