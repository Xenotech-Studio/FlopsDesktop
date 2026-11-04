'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function fixture({ local = null, env = {}, run = () => '', verifyApp = async () => {} } = {}) {
  const messages = [];
  const context = {
    require: name => name === 'node:fs' ? { existsSync: () => local !== null, readFileSync: () => typeof local === 'string' ? local : JSON.stringify(local) }
      : name === 'node:child_process' ? { execFileSync: run }
      : name === './verify-browser-release.cjs' ? { verifyApp } : require(name),
    process: { platform: 'darwin', execPath: process.execPath, env },
    console: { log: text => messages.push(text), warn: text => messages.push(text) },
    __dirname, module: { exports: {} },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'mac-notarization.cjs'), 'utf8'), context);
  return { hooks: context.module.exports, messages, env };
}
const mac = { electronPlatformName: 'darwin', packager: { config: { mac: { notarize: true } } } };

test('missing credentials fail without exposing raw command errors', () => {
  const { hooks } = fixture({ run: () => { throw Error('secret-argv'); } });
  assert.throws(() => hooks.beforePack(mac), error => /command failed/.test(error.message) && !String(error).includes('secret-argv') && !error.cause);
});
test('legacy URL/token config falls back to existing profile', () => {
  const f = fixture({local: {serverUrl:'https://example.test',accessToken:'fake-upload-token'}});
  f.hooks.beforePack(mac);
  assert.equal(f.env.APPLE_KEYCHAIN_PROFILE, 'flops-notarize');
});
const account = {APPLE_ID:'test@example.invalid',APPLE_TEAM_ID:'TESTTEAM',APPLE_APP_SPECIFIC_PASSWORD:'fake-test-password'};
test('local file wins over environment and keychain for app and DMG', () => {
  const calls=[];
  const f=fixture({local: {...account,FLOPS_SERVER_URL:'https://example.test',FLOPS_ACCESS_TOKEN:'fake-token'},env:{...account,APPLE_ID:'other@example.invalid',APPLE_API_KEY:'unused',APPLE_KEYCHAIN_PROFILE:'unused'},run:(_cmd,args)=>{calls.push(args);return '{"id":"test-id","status":"Accepted"}';}});
  f.hooks.beforePack(mac);
  assert.equal(f.env.APPLE_ID,account.APPLE_ID);
  assert.equal(f.env.APPLE_API_KEY,undefined); assert.equal(f.env.APPLE_KEYCHAIN_PROFILE,undefined);
  f.hooks.artifactBuildCompleted({file:'/fixture/App.dmg',packager:{config:{dmg:{writeUpdateInfo:false}}}});
  for(const args of calls.slice(0,2)) assert.equal(args[args.indexOf('--password')+1],account.APPLE_APP_SPECIFIC_PASSWORD);
  assert.ok(!f.messages.join(' ').includes(account.APPLE_APP_SPECIFIC_PASSWORD));
});
test('environment credentials remain supported',()=>{
  const f=fixture({env:{...account}});f.hooks.beforePack(mac);assert.equal(f.env.APPLE_ID,account.APPLE_ID);
});
test('partial or invalid file fails closed without mixing or leaking data',()=>{
  for(const local of [{APPLE_ID:'partial'},'{bad-secret-json',[]]) {
    assert.throws(()=>fixture({local,env:{...account}}).hooks.beforePack(mac),e=>/upload-config.json/.test(e.message)&&!String(e).includes('bad-secret-json'));
  }
});
test('normal build never invokes icon generation or sharp',()=>{
  const source=fs.readFileSync(path.join(__dirname,'build-all.js'),'utf8');
  assert.doesNotMatch(source,/generate-app-icons|generate-icon-ico|require\(['"]sharp/);
});
test('non-mac builds need no credentials; explicit local builds warn', () => {
  const f = fixture({ run: () => assert.fail('must not access keychain') });
  f.hooks.beforePack({ electronPlatformName: 'win32' });
  f.hooks.beforePack({ ...mac, packager: { config: { mac: { notarize: false } } } });
  assert.match(f.messages[0], /NOT notarized, NOT releasable/);
});
test('failed app verification propagates to builder', async () => {
  const { hooks } = fixture({ verifyApp: async () => { throw Error('missing ticket'); } });
  await assert.rejects(hooks.afterSign({ ...mac, appOutDir: '/fixture',
    packager: { ...mac.packager, appInfo: { productFilename: 'App' } } }), /missing ticket/);
});
test('rejected DMG is never stapled; accepted DMG is stapled and assessed', () => {
  const event = { file: '/fixture/App.dmg', packager: { config: { dmg: { writeUpdateInfo: false } } } };
  const calls = [];
  const rejected = fixture({ run: (cmd, args) => { calls.push(args); return '{"id":"test-id","status":"Invalid"}'; } });
  assert.throws(() => rejected.hooks.artifactBuildCompleted(event), /DMG rejected/);
  assert.equal(calls.length, 1);
  calls.length = 0;
  fixture({ run: (cmd, args) => { calls.push(args); return '{"id":"test-id","status":"Accepted"}'; } }).hooks.artifactBuildCompleted(event);
  assert.equal(calls.length, 4);
  assert.equal(calls[1][1], 'staple');
  assert.equal(calls[2][1], 'validate');
  assert.equal(calls[3][0], '--assess');
});
test('final gate pairs only current build artifacts and propagates failure', () => {
  const result = { configuration: {}, artifactPaths: ['/out/App-x64-mac.zip', '/out/App-x64.dmg'] };
  let args;
  fixture({ run: (cmd, a) => { args = a; } }).hooks.afterAllArtifactBuild(result);
  assert.deepEqual(Array.from(args).slice(1), result.artifactPaths);
  assert.throws(() => fixture().hooks.afterAllArtifactBuild({ ...result, artifactPaths: [result.artifactPaths[0]] }), /Missing matching DMG/);
  assert.throws(() => fixture({ run: () => { throw Error('gate rejected'); } }).hooks.afterAllArtifactBuild(result), /gate rejected/);
});
