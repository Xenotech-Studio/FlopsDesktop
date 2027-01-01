'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync, spawn } = require('node:child_process');
const { assertNoSharedRuntime } = require('./check-dev-idle.cjs');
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
function developmentSwitches(env = process.env) {
  return [
    '--flops-development-instance',
    ...(env[PRESENTATION_DIAGNOSTICS_ENV] === '1' ? ['--cobrowser-presentation-diagnostics'] : []),
  ];
}
async function launchDevApp({ supervised = false, isStopping = () => false } = {}) {
  if (process.platform === 'darwin') await assertNoSharedRuntime();
  const executable = await prepare();
  const reusablePid = process.platform === 'darwin' ? await assertNoSharedRuntime() : undefined;
  if (isStopping()) return;
  if (reusablePid) console.log(`[dev] 复用开发版 Core (PID ${reusablePid})`);
  console.log(`[dev] executable: ${executable}`);
  console.log('[dev] --flops-development-instance; normal FlopsDesktop data; ad-hoc signature on macOS');
  const switches = developmentSwitches();
  if (supervised) switches.push('--flops-dev-supervised');
  if (switches.includes('--cobrowser-presentation-diagnostics')) {
    console.log(`[dev] CoBrowser presentation diagnostics enabled by ${PRESENTATION_DIAGNOSTICS_ENV}=1`);
  }
  const env = { ...process.env };
  // Electron checks for the variable's presence, including an empty value on Windows.
  delete env.ELECTRON_RUN_AS_NODE;
  return spawn(executable, [root, ...switches], {
    cwd: root, detached: supervised,
    env,
    stdio: supervised ? ['pipe', 'pipe', 'inherit'] : 'inherit',
  });
}
async function main() {
  if (process.argv.includes('--prepare-only')) { console.log(await prepare()); return; }
  const child = await launchDevApp();
  child.on('error', error => { console.error(error); process.exitCode = 1; });
  child.on('exit', code => { process.exitCode = code ?? 1; });
}
module.exports = { prepare, bundleInfo, launchDevApp, developmentSwitches, PRESENTATION_DIAGNOSTICS_ENV };
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
