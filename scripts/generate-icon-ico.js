#!/usr/bin/env node
/**
 * 从 build/icon.png 生成 build/icon.ico，供 Windows 打包使用。
 * exe 与「发送到桌面快捷方式」会使用嵌入的 .ico，否则可能显示 Electron 默认图标。
 */
const fs = require("fs");
const path = require("path");

const rootDir = path.resolve(__dirname, "..");
const pngPath = path.join(rootDir, "build", "icon.png");
const icoPath = path.join(rootDir, "build", "icon.ico");

if (!fs.existsSync(pngPath)) {
  console.warn("build/icon.png 不存在，跳过生成 icon.ico");
  process.exit(0);
}

let toIco;
try {
  toIco = require("to-ico");
} catch (e) {
  console.warn("未安装 to-ico，跳过生成 icon.ico。可执行: yarn add -D to-ico");
  process.exit(0);
}

(async () => {
  try {
    const buf = fs.readFileSync(pngPath);
    const icoBuf = await toIco([buf], { resize: true });
    fs.writeFileSync(icoPath, icoBuf);
    console.log("已生成 build/icon.ico");
  } catch (err) {
    console.error("生成 icon.ico 失败:", err.message);
    process.exit(1);
  }
})();
