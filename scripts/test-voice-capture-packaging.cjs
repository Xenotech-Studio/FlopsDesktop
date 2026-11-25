const { test } = require('node:test');
const assert = require('node:assert/strict');
test('packaging keeps universal helper outside asar and preserves notarization hooks',()=>{
  const config=require('../package.json').build;
  assert.equal(config.beforePack,'scripts/mac-before-pack.cjs');
  assert.equal(config.afterSign,'scripts/mac-notarization.cjs');
  assert.ok(config.mac.binaries.includes('Contents/Resources/voice-capture/flops-voice-capture'));
  assert.equal(config.mac.extraResources[0].to,'voice-capture/flops-voice-capture');
  assert.ok(config.mac.extendInfo.NSMicrophoneUsageDescription);
  assert.match(require('node:fs').readFileSync(config.mac.entitlementsInherit,'utf8'),/com.apple.security.device.audio-input/);
});
test('beforePack runs notarization gate before mac compilation and skips compilation on Windows',()=>{
  const vm=require('node:vm'),fs=require('node:fs');const calls=[];
  const context={module:{exports:{}}, require:name=>name==='node:path'?require('node:path'):name==='./bundle-portability.cjs'?{verifyLinks:()=>calls.push('links'),verifyMacArchitecture:()=>calls.push('arch')}:name==='./mac-notarization.cjs'?{beforePack:()=>calls.push('notary')}:name==='./build-windows-system-volume.cjs'?{buildWindowsSystemVolume:arch=>calls.push('windows:'+arch)}:name==='./build-system-volume.cjs'?{buildSystemVolume:arch=>calls.push(`volume:${arch}`)}:name==='./build-native-scroll.cjs'?{buildNativeScroll:arch=>calls.push(`scroll:${arch}`)}:name==='./build-mac-workspace-keys.cjs'?{buildMacWorkspaceKeys:arch=>calls.push(`workspace-keys:${arch}`)}:{buildVoiceCapture:()=>calls.push('build')}};
  vm.runInNewContext(fs.readFileSync(require.resolve('./mac-before-pack.cjs'),'utf8'),context);
  context.module.exports({electronPlatformName:'darwin',arch:'arm64',packager:{projectDir:'/fixture'}});assert.deepEqual(calls,['links','arch','notary','build','scroll:arm64','volume:arm64','workspace-keys:arm64']);
  calls.length=0;context.module.exports({electronPlatformName:'win32',arch:'x64'});assert.deepEqual(calls,['notary','windows:x64']);
});
