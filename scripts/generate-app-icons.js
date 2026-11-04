#!/usr/bin/env node
/** 从 iOS 原图生成发布资源与明暗预览：node scripts/generate-app-icons.js */
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'artifacts/app-icons/final');
const SIZES = [16, 32, 48, 64, 128, 256, 512, 1024];
const WINDOWS_SIZES = [16, 32, 48, 64, 128, 256];

// 使用 PNG 压缩帧，保留每档独立缩采样结果及 alpha。
function ico(frames) {
  const head = Buffer.alloc(6 + 16 * frames.length);
  head.writeUInt16LE(1, 2); head.writeUInt16LE(frames.length, 4);
  let offset = head.length;
  frames.forEach(({ size, data }, i) => {
    const p = 6 + 16 * i;
    head[p] = head[p + 1] = size === 256 ? 0 : size;
    head.writeUInt16LE(1, p + 4); head.writeUInt16LE(32, p + 6);
    head.writeUInt32LE(data.length, p + 8); head.writeUInt32LE(offset, p + 12);
    offset += data.length;
  });
  return Buffer.concat([head, ...frames.map(f => f.data)]);
}
function icns(frames) {
  // 包含 Retina 对应项；各项均直接由 1024 源图缩采样。
  const entries = [['icp4',16],['icp5',32],['icp6',64],['ic07',128],['ic08',256],['ic09',512],['ic10',1024],['ic11',32],['ic12',64],['ic13',256],['ic14',512]];
  const chunks = entries.map(([type, size]) => {
    const data = frames.get(size), header = Buffer.alloc(8);
    header.write(type); header.writeUInt32BE(data.length + 8, 4);
    return Buffer.concat([header, data]);
  });
  const head = Buffer.alloc(8); head.write('icns');
  head.writeUInt32BE(8 + chunks.reduce((n, b) => n + b.length, 0), 4);
  return Buffer.concat([head, ...chunks]);
}
async function macMask() {
  // 传统 Electron ICNS 也要支持旧 macOS：显式超椭圆轮廓，不依赖新版系统遮罩。
  const size = 1024, data = Buffer.alloc(size * size * 4, 255);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const d = Math.pow(Math.abs((x + .5 - 512) / 512), 5) + Math.pow(Math.abs((y + .5 - 512) / 512), 5);
    data[(y * size + x) * 4 + 3] = d <= 1 ? 255 : 0;
  }
  return sharp(data, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer();
}
async function windowsFrame(frame, size) {
  // 每档单独抗锯齿遮罩，只裁四角，不再次缩放线稿；小图标略增圆角以保持可辨。
  const scale = 8, radius = size * (size <= 32 ? 0.25 : 0.22);
  const mask = await sharp(Buffer.from(`<svg width="${size * scale}" height="${size * scale}"><rect width="${size * scale}" height="${size * scale}" rx="${radius * scale}" fill="white"/></svg>`))
    .resize(size, size, { kernel: 'lanczos3' }).png().toBuffer();
  return sharp(frame).composite([{ input: mask, blend: 'dest-in' }]).png().toBuffer();
}
async function preview(dir, variant, platform, frames, theme) {
  const bg = theme === 'light' ? '#eeeeee' : '#202328';
  const fg = theme === 'light' ? '#202328' : '#eeeeee';
  const sizes = platform === 'windows' ? WINDOWS_SIZES : SIZES;
  const width = platform === 'windows' ? 840 : 2424, height = platform === 'windows' ? 380 : 1140;
  let x = 24; const overlays = [];
  const labels = [];
  for (const size of sizes) {
    const slot = Math.max(size, 72);
    const left = x + Math.floor((slot-size)/2);
    overlays.push({ input: frames.get(size), left, top: 72 });
    labels.push(`<text x="${x}" y="48">${size}px</text>`);
    x += slot + 24;
  }
  const svg = `<svg width="${width}" height="${height}"><g font-family="sans-serif" font-size="16" fill="${fg}">${labels.join('')}<text x="24" y="${height - 20}">${variant} / ${platform} / ${theme} — native pixel sizes</text></g></svg>`;
  overlays.push({ input: Buffer.from(svg), left: 0, top: 0 });
  await sharp({ create: { width, height, channels: 4, background: bg } }).composite(overlays).png().toFile(path.join(dir, `${platform}-${theme}.png`));
}
async function main() {
  if (process.argv.length > 2) throw new Error('用法: node scripts/generate-app-icons.js');
  const dir = OUT; fs.mkdirSync(dir, { recursive: true });
  const file = path.join(ROOT, 'assets/app-icon-sources/Icon-1024.png');
  const source = fs.readFileSync(file);
  const meta = await sharp(source).metadata();
  if (meta.width !== 1024 || meta.height !== 1024) throw new Error('源图必须为 1024×1024');
  // 原图构图和白底保持不变；ICO 与 ICNS 使用各自的四角透明遮罩。
  const mac = await sharp(source).composite([{ input: await macMask(), blend: 'dest-in' }]).png().toBuffer();
  const frames = new Map(), macFrames = new Map(), windowsFrames = new Map();
  for (const size of SIZES) {
    frames.set(size, size === 1024 ? source : await sharp(source).resize(size, size, { kernel:'lanczos3' }).png().toBuffer());
    macFrames.set(size, await sharp(mac).resize(size, size, { kernel:'lanczos3' }).png().toBuffer());
    fs.writeFileSync(path.join(dir, `icon-${size}.png`), frames.get(size));
    fs.writeFileSync(path.join(dir, `mac-${size}.png`), macFrames.get(size));
  }
  for (const size of WINDOWS_SIZES) {
    windowsFrames.set(size, await windowsFrame(frames.get(size), size));
    fs.writeFileSync(path.join(dir, `windows-${size}.png`), windowsFrames.get(size));
  }
  const outputs = { png: source, ico: ico(WINDOWS_SIZES.map(size=>({size,data:windowsFrames.get(size)}))), icns: icns(macFrames) };
  for (const [ext, data] of Object.entries(outputs)) fs.writeFileSync(path.join(ROOT, 'assets', `icon.${ext}`), data);
  for (const theme of ['light','dark']) {
    await preview(dir, 'rounded white background', 'windows', windowsFrames, theme);
    await preview(dir, 'iOS original', 'macos', macFrames, theme);
    // 单独的小尺寸截图：左侧原始像素，右侧最近邻放大，便于审阅真实细节。
    const overlays = [];
    for (const [i, size] of [16,32].entries()) {
      overlays.push({ input: windowsFrames.get(size), left:24, top:24+i*160 });
      overlays.push({ input: await sharp(windowsFrames.get(size)).resize(size*4,size*4,{kernel:'nearest'}).png().toBuffer(), left:96, top:24+i*160 });
    }
    await sharp({create:{width:256,height:336,channels:4,background:theme==='light'?'#eeeeee':'#202328'}}).composite(overlays).png().toFile(path.join(dir,`small-${theme}.png`));
  }
  console.log(`已更新 assets/icon.png、icon.ico、icon.icns；预览: ${dir}`);
}
main().catch(error=>{console.error(error);process.exitCode=1;});
