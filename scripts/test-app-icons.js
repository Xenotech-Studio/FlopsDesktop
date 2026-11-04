#!/usr/bin/env node
// 校验实际发布文件的帧、源图一致性和打包路径，防止旧路径脱节回归。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const sharp = require('sharp');
const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file));
async function checkFrame(data, size) {
  const meta = await sharp(data).metadata();
  assert.equal(meta.width, size); assert.equal(meta.height, size);
  await sharp(data).raw().toBuffer();
}
async function main() {
  assert.deepEqual(read('assets/icon.png'), read('assets/app-icon-sources/Icon-1024.png'));
  const ico = read('assets/icon.ico');
  assert.equal(ico.readUInt16LE(2), 1); assert.equal(ico.readUInt16LE(4), 6);
  for (const [i,size] of [16,32,48,64,128,256].entries()) {
    const p = 6 + 16*i, length = ico.readUInt32LE(p+8), offset = ico.readUInt32LE(p+12);
    assert.equal(ico[p] || 256, size); assert.equal(ico[p+1] || 256, size);
    const frame = ico.subarray(offset,offset+length);
    await checkFrame(frame, size);
    assert.deepEqual(frame, read(`artifacts/app-icons/final/icon-${size}.png`));
  }
  const icns = read('assets/icon.icns');
  assert.equal(icns.toString('ascii',0,4),'icns'); assert.equal(icns.readUInt32BE(4),icns.length);
  const expected = {icp4:16,icp5:32,icp6:64,ic07:128,ic08:256,ic09:512,ic10:1024,ic11:32,ic12:64,ic13:256,ic14:512};
  for (let p=8;p<icns.length;) {
    const type = icns.toString('ascii',p,p+4), length=icns.readUInt32BE(p+4);
    assert.ok(expected[type]); assert.ok(length>8 && p+length<=icns.length);
    const frame=icns.subarray(p+8,p+length);
    await checkFrame(frame,expected[type]);
    assert.deepEqual(frame,read(`artifacts/app-icons/final/mac-${expected[type]}.png`));
    delete expected[type]; p+=length;
  }
  assert.equal(Object.keys(expected).length,0);
  const config=JSON.parse(read('package.json')).build;
  assert.equal(config.icon,'assets/icon.png'); assert.equal(config.mac.icon,'assets/icon.icns');
  for(const key of ['icon']) assert.equal(config.win[key],'assets/icon.ico');
  assert.equal(config.nsis.installerIcon,'assets/icon.ico'); assert.equal(config.nsis.uninstallerIcon,'assets/icon.ico');
  // 验证运行时默认、历史设置回退和透明细线稿选项，不启动应用或读取用户设置。
  const main=read('main.js').toString();
  const start=main.indexOf('const APP_ICON_PATH ='),end=main.indexOf('\n/**',start);
  let appIcon='tray-icon';
  const ctx=vm.createContext({path,fs,ASSETS_DIR:path.join(root,'assets'),TRAY_ICON_LINED_PATH:path.join(root,'assets/icon-thin.png'),settings:{readWindowCloseSetting:()=>({appIcon})}});
  vm.runInContext(main.slice(start,end),ctx);
  for(const id of ['tray-icon','icon','icon-alt','unknown']) {
    appIcon=id; assert.equal(vm.runInContext('getSelectedIconPath()',ctx),path.join(root,'assets/icon.png'));
  }
  appIcon='icon-thin'; assert.equal(vm.runInContext('getSelectedIconPath()',ctx),path.join(root,'assets/icon-thin.png'));
  console.log('图标源图、ICO 六档、ICNS 十一帧、发布路径与默认图标回退均通过');
}
main().catch(error=>{console.error(error);process.exitCode=1;});
