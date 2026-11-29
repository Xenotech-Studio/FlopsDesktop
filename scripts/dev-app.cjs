'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync, spawn } = require('node:child_process');
const { enable } = require('./fuse-dev.cjs');
const root = path.resolve(__dirname, '..');
const PRESENTATION_DIAGNOSTICS_ENV = 'FLOPS_COBROWSER_PRESENTATION_DIAGNOSTICS';
function run(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  if (result.error || result.status !== 0) throw Error(`${command}: ${result.stderr || result.error || result.status}`);
  return result.stdout;
}
function bundleInfo(pkg) {
  return { CFBundleName: pkg.build.productName, CFBundleDisplayName: pkg.build.productName,
    CFBundleIdentifier: pkg.build.appId, CFBundleIconFile: 'flops.icns',
    ...pkg.build.mac.extendInfo };
}
// Fresh, private copies are never rebuilt in place: a previous dev may still be running.
async function prepare() {
  if (process.platform !== 'darwin') return require('electron');
  const pkg = require('../package.json');
  const parent = path.join(root, 'node_modules/.flops-dev-apps');
  fs.mkdirSync(parent, { recursive: true });
  const directory = fs.mkdtempSync(path.join(parent, 'run-'));
  const appPath = path.join(directory, `${pkg.build.productName}.app`);
  run('/usr/bin/ditto', [path.join(root, 'node_modules/electron/dist/Electron.app'), appPath]);
  const plist = path.join(appPath, 'Contents/Info.plist');
  for (const [key, value] of Object.entries(bundleInfo(pkg))) {
    run('/usr/bin/plutil', ['-replace', key, '-string', value, plist]);
  }
  fs.copyFileSync(path.join(root, pkg.build.mac.icon), path.join(appPath, 'Contents/Resources/flops.icns'));
  // Keep Electron's executable name/default_app so app.isPackaged remains false.
  // Do not preserve the upstream signing identifier after changing CFBundleIdentifier.
  run('/usr/bin/codesign', ['--force', '--deep', '--sign', '-',
    '--preserve-metadata=entitlements,flags,runtime', appPath]);
  await enable(appPath);
  return path.join(appPath, 'Contents/MacOS/Electron');
}
function assertNoSharedRuntime(runCommand = run, inspect = spawnSync) {
  const processes = runCommand('/bin/ps', ['-axo', 'pid=,command=']);
  const conflicts = processes.split('\n').filter(line =>
    /(?:FlopsDesktop\.app\/Contents\/MacOS\/|FlopsDesktop\/node_modules\/electron\/dist\/Electron\.app\/Contents\/MacOS\/Electron|FlopsDesktop\/python_core\/runtime\.py)/.test(line)
    && !line.includes(' --type=') && !line.includes('--flops-identity-probe'));
  const endpoint = new URL(process.env.FLOPS_RUNTIME_URL || 'http://127.0.0.1:18300');
  const port = endpoint.port || (endpoint.protocol === 'https:' ? '443' : '80');
  const listener = inspect('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8', timeout: 15000 });
  if (listener.error || listener.stderr?.trim() || ![0, 1].includes(listener.status)) throw Error('Cannot inspect runtime port; refusing startup.');
  if (listener.stdout?.trim()) conflicts.push(`runtime port ${port}: PID ${listener.stdout.trim()}`);
  if (conflicts.length) throw Error(`Existing Desktop/core may share persistent data. Exit it yourself before yarn dev; nothing was stopped.\n${conflicts.join('\n')}`);
}
function developmentSwitches(env = process.env) {
  return [
    '--flops-development-instance',
    ...(env[PRESENTATION_DIAGNOSTICS_ENV] === '1' ? ['--cobrowser-presentation-diagnostics'] : []),
  ];
}
async function main() {
  if (process.argv.includes('--prepare-only')) { console.log(await prepare()); return; }
  if (process.platform === 'darwin') assertNoSharedRuntime();
  const executable = await prepare();
  if (process.platform === 'darwin') assertNoSharedRuntime();
  console.log(`[dev] executable: ${executable}`);
  console.log('[dev] --flops-development-instance; normal FlopsDesktop data; ad-hoc signature on macOS');
  const switches = developmentSwitches();
  if (switches.includes('--cobrowser-presentation-diagnostics')) {
    console.log(`[dev] CoBrowser presentation diagnostics enabled by ${PRESENTATION_DIAGNOSTICS_ENV}=1`);
  }
  const child = spawn(executable, [root, ...switches], { cwd: root, stdio: 'inherit' });
  child.on('error', error => { console.error(error); process.exitCode = 1; });
  child.on('exit', code => { process.exitCode = code ?? 1; });
}
module.exports = { prepare, bundleInfo, assertNoSharedRuntime, developmentSwitches, PRESENTATION_DIAGNOSTICS_ENV };
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
