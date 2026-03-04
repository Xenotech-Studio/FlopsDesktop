# Windows 打包（国内网络）

## 问题

`yarn build` 时若报错：下载 `winCodeSign-2.6.0.7z` 超时（连 GitHub 失败），可按下述方式处理。

## 方案一：使用镜像（已配置）

项目根目录已配置 `.npmrc`，使用 npmmirror 镜像：

```
ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/
```

先直接重新执行 `yarn build` 或 `yarn build quick`。若仍卡在 winCodeSign 下载，再用方案二。

## 方案二：手动下载 winCodeSign

部分环境下镜像对 winCodeSign 不生效，需手动下载并放入缓存目录。

1. **下载**（任选其一）  
   - npmmirror：<https://registry.npmmirror.com/binary.html?path=electron-builder-binaries%2FwinCodeSign-2.6.0%2F> 中下载 `winCodeSign-2.6.0.7z`  
   - 华为云镜像：<https://mirrors.huaweicloud.com/electron-builder-binaries/winCodeSign-2.6.0/>  
   - 百度网盘（网友分享）：搜索「electron-builder winCodeSign 百度网盘」等

2. **解压并放置**  
   - 将 `winCodeSign-2.6.0.7z` 解压  
   - 把解压得到的 **文件夹** `winCodeSign-2.6.0` 放到：
     ```
     %LOCALAPPDATA%\electron-builder\Cache\winCodeSign\
     ```
     即：`C:\Users\<你的用户名>\AppData\Local\electron-builder\Cache\winCodeSign\`  
   - 最终目录结构类似：`...\Cache\winCodeSign\winCodeSign-2.6.0\` 下有 `rcedit.exe` 等文件

3. **重新打包**  
   再执行 `yarn build` 或 `yarn build quick`。

## 若不需要 exe 自定义图标

若可以接受主程序 exe 使用默认图标，可在 `package.json` 的 `build.win` 中设：

```json
"signAndEditExecutable": false
```

这样不会触发 winCodeSign 下载，但 exe 图标不会变成 Colored。
