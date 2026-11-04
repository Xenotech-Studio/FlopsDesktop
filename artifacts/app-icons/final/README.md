# 最终图标与验证

源图：`assets/app-icon-sources/Icon-1024.png`，原样复制自 FlopsMobile 的 `ios/FlopsMobile/Images.xcassets/AppIcon.appiconset/Icon-1024.png`。

源图和通用 `assets/icon.png` 字节一致，SHA-256：
`23481eea079112fc0125753b082434da9f6a400c65bd34835bc39cf24440f7ec`。

## 一键生成

在 FlopsDesktop 根目录运行 `yarn generate-app-icons`，再运行 `node scripts/test-app-icons.js`。

- 不裁切、不放大主体、不重新绘制，不再采用早期 A/B 候选图。
- `assets/icon.png`：原始 1024 白底图，与源图字节一致。
- `assets/icon.ico`：16/32/48/64/128/256，分别从原始 1024 缩采样。
- `assets/icon.icns`：16–1024，包含 Retina 项，共 11 帧。仅将四角按超椭圆轮廓变透明，保留白底和图案原位置；传统 ICNS 需兼容旧 macOS，不能假定所有系统都会自动加圆角。
- build-all 的三个桌面构建入口均调用新生成器。旧 generate-icon-ico.js 转发到同一生成器，不再写入 build/icon.ico，不再缺输入静默跳过。
- package.json 明确指定 mac.icon、win.icon、NSIS 安装/卸载图标，均读取 assets/ 下的产物。
- 默认窗口使用新 icon.png；历史 icon-alt 设置回退到新图标。托盘继续使用透明 icon-thin.png 进行 Windows 明暗着色及 macOS Template 渲染。

## 预览

`windows-light.png`、`windows-dark.png`、`macos-light.png`、`macos-dark.png` 包含 16/32/48/64/128/256/512/1024 原始像素尺寸。
`small-light.png`、`small-dark.png`：上排 16px，下排 32px；左边真实尺寸，右边最近邻放大 4 倍。
`icon-N.png` / `mac-N.png`：各档独立图片。

实际目视检查：32px 中心环和轨道可读；16px 保留整体轮廓，但细小节点与轨道有所合并。为保持指定原图，本次未制作简化重绘版。

## 实际打包验证

使用 electron-builder 的 macOS arm64 ZIP 目标，输出 `release/icon-validation/FlopsDesktop-0.4.2-mac.zip`。验证包不签名、不公证、不发布；使用本机已有的 Python runtime。

```sh
CSC_IDENTITY_AUTO_DISCOVERY=false yarn electron-builder --mac zip --arm64 --publish never -c.mac.identity=null -c.mac.notarize=false -c.directories.output=release/icon-validation
```

直接从 ZIP 读取 `FlopsDesktop.app/Contents/Info.plist`：`CFBundleIconFile = icon.icns`。再提取 ZIP 内 `FlopsDesktop.app/Contents/Resources/icon.icns`，保存为本目录 `packaged-icon.icns`；与 `assets/icon.icns` 逐字节比较相同。使用独立 Pillow 解码器读取全部 11 帧成功，并导出 `packaged-icon-512.png` 实际查看。

核对记录见 `package-verification.json`。验证了真实包内资源；未执行安装、签名发布或 Windows 实机安装验证。

## 旧资源

- 旧紫蓝 `assets/icon.png` 和 `assets/icon-alt.png` 已归档到 `docs/archive/app-icons/`，退出发布资源及图标选项。
- `assets/icon-thin.png` 保留：仍用于透明托盘图与可选细体窗口图标。
- `assets/tray-icon.png` 保留：旧托盘路径常量仍引用它；默认窗口不再使用它。
- 早期两套候选源图与预览已清理，最终源图唯一。
