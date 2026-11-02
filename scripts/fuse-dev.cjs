'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { getCurrentFuseWire, flipFuses, FuseVersion, FuseV1Options } = require('@electron/fuses');

function assertIdle(appPath, run = spawnSync) {
  const result = run('/usr/sbin/lsof', ['-n', '-P', '-t', '+D', appPath], { encoding: 'utf8', timeout: 15000 });
  if (result.stdout?.trim()) throw Error('Electron.app 正在使用中；请自行退出 dev 及其 Helper 后重试。不会终止任何进程。');
  if (result.error || result.status !== 1 || result.stderr?.trim()) throw Error('无法确认 Electron.app 未被占用，拒绝修改。');
}
function command(run, args) {
  const result = run('/usr/bin/codesign', args, { encoding: 'utf8', timeout: 120000 });
  if (result.error || result.status !== 0) throw Error('codesign 失败；不要启动此副本。退出所有 dev 后重跑 fuse:dev，或重新安装 Electron 后重跑。');
}
async function enable(appPath, { run = spawnSync, read = getCurrentFuseWire, flip = flipFuses, idle = assertIdle } = {}) {
  idle(appPath, run);
  const wire = await read(appPath);
  const state = wire[FuseV1Options.EnableCookieEncryption];
  if (![48, 49].includes(state)) throw Error('不支持的 Cookie fuse 状态，拒绝修改。');
  if (state === 49) {
    const valid = run('/usr/bin/codesign', ['--verify', '--deep', '--strict', appPath], { encoding: 'utf8', timeout: 120000 });
    if (!valid.error && valid.status === 0) return 'Cookie fuse 已开启且签名有效；未修改。';
    // Recover a previous interruption between fuse write and signing.
  }
  idle(appPath, run);
  if (state === 48) await flip(appPath, { version: FuseVersion.V1, [FuseV1Options.EnableCookieEncryption]: true });
  // Preserve per-component entitlements and runtime flags; never add --no-sandbox.
  command(run, ['--force', '--deep', '--sign', '-', '--preserve-metadata=identifier,entitlements,flags,runtime', appPath]);
  command(run, ['--verify', '--deep', '--strict', appPath]);
  if ((await read(appPath))[FuseV1Options.EnableCookieEncryption] !== 49) throw Error('签名后 fuse 校验失败；不要启动此副本。');
  return 'Cookie fuse = Enabled；ad-hoc 签名校验通过。未启动 Electron。';
}
async function main() {
  if (process.platform !== 'darwin') throw Error('fuse:dev 当前仅支持 macOS。');
  const root = path.resolve(__dirname, '..');
  const target = path.join(root, 'node_modules/electron/dist/Electron.app');
  if (fs.realpathSync(target) !== target) throw Error('Electron.app 路径含符号链接，拒绝修改外部副本。');
  const lock = path.join(root, 'node_modules/.flops-dev-fuse.lock');
  let handle;
  try { handle = fs.openSync(lock, 'wx', 0o600); }
  catch { throw Error('存在 fuse 脚本锁；确认没有另一个 fuse:dev 正在执行后再处理该锁。'); }
  try { console.log(await enable(target)); }
  finally { fs.closeSync(handle); fs.unlinkSync(lock); }
}
module.exports = { enable, assertIdle };
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
